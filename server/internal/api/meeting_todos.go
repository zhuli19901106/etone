package api

import (
	"context"
	"errors"
	"log"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"etone/server/internal/ai"
	"etone/server/internal/realtime"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

type MeetingTodoDraft struct {
	ID              string     `json:"id"`
	OrgID           string     `json:"org_id"`
	MeetingID       string     `json:"meeting_id"`
	DocID           *string    `json:"doc_id,omitempty"`
	Title           string     `json:"title"`
	Description     string     `json:"description"`
	Location        string     `json:"location"`
	AssigneeID      *string    `json:"assignee_id"`
	Assignee        *UserInfo  `json:"assignee,omitempty"`
	AssigneeRaw     string     `json:"assignee_raw"`
	DueText         string     `json:"due_text"`
	StartAt         *time.Time `json:"start_at"`
	EndAt           *time.Time `json:"end_at"`
	AllDay          bool       `json:"all_day"`
	IncludeCalendar bool       `json:"include_calendar"`
	SourceQuote     string     `json:"source_quote"`
	State           string     `json:"state"`
	TodoID          *string    `json:"todo_id,omitempty"`
	EventID         *string    `json:"event_id,omitempty"`
	ConfirmedAt     *time.Time `json:"confirmed_at,omitempty"`
	CreatedAt       time.Time  `json:"created_at"`
	UpdatedAt       time.Time  `json:"updated_at"`
}

type MeetingTodoDraftsResponse struct {
	CanManage bool               `json:"can_manage"`
	Extracted bool               `json:"extracted"`
	Status    string             `json:"status"`
	Error     string             `json:"error"`
	Drafts    []MeetingTodoDraft `json:"drafts"`
}

func normalizeForQuoteMatch(s string) string {
	return strings.Map(func(r rune) rune {
		if unicode.IsSpace(r) || r == '@' || r == '*' || r == '`' {
			return -1
		}
		return r
	}, s)
}

func (s *Server) meetingParticipantRoster(ctx context.Context, meetingID string) ([]mentionPerson, map[string]string) {
	rows, err := s.DB.Query(ctx, `
		SELECT u.id::text, u.display_name
		FROM users u
		WHERE u.id IN (
			SELECT user_id FROM meeting_participants WHERE meeting_id = $1
			UNION
			SELECT created_by FROM meetings WHERE id = $1
		)
		ORDER BY u.display_name ASC, u.id::text ASC`, meetingID)
	if err != nil {
		return nil, map[string]string{}
	}
	defer rows.Close()
	people := []mentionPerson{}
	nameCounts := map[string]int{}
	for rows.Next() {
		var id, name string
		if rows.Scan(&id, &name) != nil {
			continue
		}
		name = strings.TrimSpace(name)
		if name == "" {
			continue
		}
		people = append(people, mentionPerson{ID: id, Name: name, ascii: isASCIIWordName(name)})
		nameCounts[strings.ToLower(name)]++
	}
	nameMap := map[string]string{}
	for _, p := range people {
		key := strings.ToLower(p.Name)
		if nameCounts[key] == 1 {
			nameMap[key] = p.ID
		}
	}
	return people, nameMap
}

func parseChineseDate(text string, meetingDate time.Time) (time.Time, bool) {
	text = strings.TrimSpace(text)
	if text == "" {
		return time.Time{}, false
	}
	loc := meetingDate.Location()
	base := time.Date(meetingDate.Year(), meetingDate.Month(), meetingDate.Day(), 0, 0, 0, 0, loc)
	dateAt := func(y int, m time.Month, d int) time.Time {
		return time.Date(y, m, d, 0, 0, 0, 0, loc)
	}
	reYMD := regexp.MustCompile(`(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})`)
	if m := reYMD.FindStringSubmatch(text); len(m) == 4 {
		y, _ := strconv.Atoi(m[1])
		mo, _ := strconv.Atoi(m[2])
		d, _ := strconv.Atoi(m[3])
		if mo >= 1 && mo <= 12 && d >= 1 && d <= 31 {
			cand := dateAt(y, time.Month(mo), d)
			if cand.Month() == time.Month(mo) && cand.Day() == d {
				return cand, true
			}
		}
	}
	reMD := regexp.MustCompile(`(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]?`)
	if m := reMD.FindStringSubmatch(text); len(m) == 3 {
		mo, _ := strconv.Atoi(m[1])
		d, _ := strconv.Atoi(m[2])
		if mo >= 1 && mo <= 12 && d >= 1 && d <= 31 {
			cand := dateAt(base.Year(), time.Month(mo), d)
			if cand.Month() != time.Month(mo) || cand.Day() != d {
				return time.Time{}, false
			}
			if cand.Before(base) {
				cand = dateAt(base.Year()+1, time.Month(mo), d)
			}
			return cand, true
		}
	}
	reSlash := regexp.MustCompile(`(?:^|[^\d])(\d{1,2})\s*/\s*(\d{1,2})(?:[^\d]|$)`)
	if m := reSlash.FindStringSubmatch(text); len(m) == 3 {
		mo, _ := strconv.Atoi(m[1])
		d, _ := strconv.Atoi(m[2])
		if mo >= 1 && mo <= 12 && d >= 1 && d <= 31 {
			cand := dateAt(base.Year(), time.Month(mo), d)
			if cand.Month() == time.Month(mo) && cand.Day() == d {
				if cand.Before(base) {
					cand = dateAt(base.Year()+1, time.Month(mo), d)
				}
				return cand, true
			}
		}
	}
	if strings.Contains(text, "大后天") {
		return base.AddDate(0, 0, 3), true
	}
	if strings.Contains(text, "后天") {
		return base.AddDate(0, 0, 2), true
	}
	if strings.Contains(text, "明天") || strings.Contains(text, "明日") {
		return base.AddDate(0, 0, 1), true
	}
	if strings.Contains(text, "今天") || strings.Contains(text, "今日") || strings.Contains(text, "今晚") {
		return base, true
	}
	reDays := regexp.MustCompile(`(\d+)\s*天(?:后|内)`)
	if m := reDays.FindStringSubmatch(text); len(m) == 2 {
		if n, err := strconv.Atoi(m[1]); err == nil && n >= 0 && n <= 365 {
			return base.AddDate(0, 0, n), true
		}
	}
	weekdayValue := func(ch string) int {
		switch ch {
		case "一", "1":
			return 1
		case "二", "2":
			return 2
		case "三", "3":
			return 3
		case "四", "4":
			return 4
		case "五", "5":
			return 5
		case "六", "6":
			return 6
		case "日", "天", "7":
			return 7
		}
		return 0
	}
	reWeek := regexp.MustCompile(`(下下周|下周|本周|这周|周|星期|礼拜)([一二三四五六日天1-7])`)
	if m := reWeek.FindStringSubmatch(text); len(m) == 3 {
		target := weekdayValue(m[2])
		if target > 0 {
			wd := int(base.Weekday())
			if wd == 0 {
				wd = 7
			}
			weekStart := base.AddDate(0, 0, -(wd - 1))
			switch m[1] {
			case "本周", "这周":
				return weekStart.AddDate(0, 0, target-1), true
			case "下周":
				return weekStart.AddDate(0, 0, 7+target-1), true
			case "下下周":
				return weekStart.AddDate(0, 0, 14+target-1), true
			default:
				offset := target - wd
				if offset < 0 {
					offset += 7
				}
				return base.AddDate(0, 0, offset), true
			}
		}
	}
	if strings.Contains(text, "下周末") {
		wd := int(base.Weekday())
		if wd == 0 {
			wd = 7
		}
		weekStart := base.AddDate(0, 0, -(wd - 1))
		return weekStart.AddDate(0, 0, 6), true
	}
	if strings.Contains(text, "周末") {
		wd := int(base.Weekday())
		if wd == 0 {
			wd = 7
		}
		offset := 6 - wd
		if offset < 0 {
			offset += 7
		}
		return base.AddDate(0, 0, offset), true
	}
	if strings.Contains(text, "下月底") || strings.Contains(text, "下月末") {
		return time.Date(base.Year(), base.Month()+2, 0, 0, 0, 0, 0, loc), true
	}
	if strings.Contains(text, "月底") || strings.Contains(text, "月末") {
		return time.Date(base.Year(), base.Month()+1, 0, 0, 0, 0, 0, loc), true
	}
	return time.Time{}, false
}

func parseClockValue(s string) (int, int, bool) {
	s = strings.TrimSpace(strings.ReplaceAll(s, "：", ":"))
	re := regexp.MustCompile(`^(\d{1,2}):(\d{2})(?::\d{2})?$`)
	m := re.FindStringSubmatch(s)
	if len(m) != 3 {
		return 0, 0, false
	}
	h, _ := strconv.Atoi(m[1])
	mi, _ := strconv.Atoi(m[2])
	if h < 0 || h > 23 || mi < 0 || mi > 59 {
		return 0, 0, false
	}
	return h, mi, true
}

func resolveMeetingTodoTimes(meetingDate time.Time, dueText, timeStart, timeEnd string) (*time.Time, *time.Time, bool) {
	date, ok := parseChineseDate(dueText, meetingDate)
	if !ok {
		return nil, nil, false
	}
	loc := meetingDate.Location()
	sh, sm, startOK := parseClockValue(timeStart)
	eh, em, endOK := parseClockValue(timeEnd)
	if !startOK {
		reClock := regexp.MustCompile(`(\d{1,2})[:：](\d{2})`)
		matches := reClock.FindAllStringSubmatch(dueText, -1)
		if len(matches) >= 1 {
			sh, _ = strconv.Atoi(matches[0][1])
			sm, _ = strconv.Atoi(matches[0][2])
			startOK = sh >= 0 && sh <= 23 && sm >= 0 && sm <= 59
		}
		if len(matches) >= 2 && !endOK {
			eh, _ = strconv.Atoi(matches[1][1])
			em, _ = strconv.Atoi(matches[1][2])
			endOK = eh >= 0 && eh <= 23 && em >= 0 && em <= 59
		}
	}
	if !startOK {
		s := time.Date(date.Year(), date.Month(), date.Day(), 0, 0, 0, 0, loc)
		e := time.Date(date.Year(), date.Month(), date.Day(), 23, 59, 59, 0, loc)
		return &s, &e, true
	}
	s := time.Date(date.Year(), date.Month(), date.Day(), sh, sm, 0, 0, loc)
	var e time.Time
	if endOK {
		e = time.Date(date.Year(), date.Month(), date.Day(), eh, em, 0, 0, loc)
		if !e.After(s) {
			e = s.Add(time.Hour)
		}
	} else {
		e = s.Add(time.Hour)
	}
	return &s, &e, false
}

func (s *Server) getMeetingTodoAccess(ctx context.Context, meetingID, orgID, userID string) (*meetingOwner, *string, bool, error) {
	m, err := s.loadMeetingOwner(ctx, meetingID)
	if err != nil {
		return nil, nil, false, err
	}
	if m.OrgID != orgID {
		return nil, nil, false, pgx.ErrNoRows
	}
	var docID *string
	var d string
	if err := s.DB.QueryRow(ctx, `SELECT id::text FROM doc_nodes WHERE meeting_id=$1 ORDER BY created_at ASC LIMIT 1`, meetingID).Scan(&d); err == nil {
		docID = &d
	}
	return m, docID, m.CreatedBy == userID, nil
}

func (s *Server) triggerMeetingTodoExtraction(meetingID string) bool {
	var got string
	err := s.DB.QueryRow(context.Background(), `
		UPDATE meeting_minutes
		SET todos_extract_status='running', todos_extract_error=''
		WHERE meeting_id=$1 AND summary <> '' AND todos_extract_status IN ('', 'failed')
		RETURNING meeting_id`, meetingID).Scan(&got)
	if err != nil {
		return false
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 150*time.Second)
		defer cancel()
		if err := s.runMeetingTodoExtraction(ctx, meetingID); err != nil {
			log.Printf("meeting todo extraction failed: %v", err)
			msg := err.Error()
			if utf8.RuneCountInString(msg) > 300 {
				msg = string([]rune(msg)[:300])
			}
			_, _ = s.DB.Exec(context.Background(), `UPDATE meeting_minutes SET todos_extract_status='failed', todos_extract_error=$2 WHERE meeting_id=$1`, meetingID, msg)
			s.broadcastMeetingTodoDrafts(context.Background(), meetingID)
		}
	}()
	return true
}

func (s *Server) broadcastMeetingTodoDrafts(ctx context.Context, meetingID string) {
	m, err := s.loadMeetingOwner(ctx, meetingID)
	if err != nil {
		return
	}
	ids := s.meetingAudienceIDs(ctx, meetingID, m.ConversationID)
	s.Hub.Broadcast(m.OrgID, ids, realtime.Event{Type: "meeting.todo_drafts", Data: map[string]any{"meeting_id": meetingID}})
}

func (s *Server) runMeetingTodoExtraction(ctx context.Context, meetingID string) error {
	m, err := s.loadMeetingOwner(ctx, meetingID)
	if err != nil {
		return err
	}
	aiCfg := ai.Load(ctx, s.DB, s.DataDir)
	if !aiCfg.LLMReady() {
		return errors.New("未开启智能摘要，无法识别待办")
	}
	var summary string
	if err := s.DB.QueryRow(ctx, `SELECT summary FROM meeting_minutes WHERE meeting_id=$1`, meetingID).Scan(&summary); err != nil {
		return err
	}
	summary = strings.TrimSpace(summary)
	if summary == "" {
		return errors.New("会议纪要为空")
	}
	meetingDate := m.CreatedAt
	var endedAt *time.Time
	if err := s.DB.QueryRow(ctx, `SELECT ended_at FROM meetings WHERE id=$1`, meetingID).Scan(&endedAt); err == nil && endedAt != nil && !endedAt.IsZero() {
		meetingDate = *endedAt
	}
	meetingDate = meetingDate.In(time.Local)
	dateLabel := meetingDate.Format("2006-01-02 15:04") + " " + weekdayCN(meetingDate)
	sctx := s.meetingSummaryContext(ctx, meetingID, m)
	items, err := aiCfg.ExtractMeetingTodos(ctx, summary, sctx, dateLabel)
	if err != nil {
		return err
	}
	_, nameMap := s.meetingParticipantRoster(ctx, meetingID)
	var docID *string
	var d string
	if err := s.DB.QueryRow(ctx, `SELECT id::text FROM doc_nodes WHERE meeting_id=$1 ORDER BY created_at ASC LIMIT 1`, meetingID).Scan(&d); err == nil {
		docID = &d
	}
	batch := uuid.NewString()
	normSummary := normalizeForQuoteMatch(summary)
	type draftInsert struct {
		title, desc, location string
		assigneeID            *string
		assigneeRaw           string
		dueText               string
		start, end            *time.Time
		allDay                bool
		includeCalendar       bool
		sourceQuote           string
	}
	rows := make([]draftInsert, 0, len(items))
	for _, item := range items {
		title := strings.TrimSpace(item.Title)
		if title == "" {
			continue
		}
		if utf8.RuneCountInString(title) > 120 {
			title = string([]rune(title)[:120])
		}
		quote := strings.TrimSpace(item.SourceQuote)
		normQuote := normalizeForQuoteMatch(quote)
		if normQuote == "" || !strings.Contains(normSummary, normQuote) {
			normTitle := normalizeForQuoteMatch(title)
			if normTitle == "" || !strings.Contains(normSummary, normTitle) {
				log.Printf("meeting todo candidate rejected (no source evidence): %s", title)
				continue
			}
			quote = title
		}
		if utf8.RuneCountInString(quote) > 500 {
			quote = string([]rune(quote)[:500])
		}
		assigneeRaw := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(item.Assignee), "@"))
		var assigneeID *string
		if assigneeRaw != "" {
			if id, ok := nameMap[strings.ToLower(assigneeRaw)]; ok && id != "" {
				assigneeID = &id
			}
		}
		dueText := strings.TrimSpace(item.DueText)
		start, end, allDay := resolveMeetingTodoTimes(meetingDate, dueText, item.TimeStart, item.TimeEnd)
		desc := strings.TrimSpace(item.Description)
		if utf8.RuneCountInString(desc) > 1000 {
			desc = string([]rune(desc)[:1000])
		}
		location := strings.TrimSpace(item.Location)
		if utf8.RuneCountInString(location) > 200 {
			location = string([]rune(location)[:200])
		}
		rows = append(rows, draftInsert{
			title: title, desc: desc, location: location,
			assigneeID: assigneeID, assigneeRaw: assigneeRaw, dueText: dueText,
			start: start, end: end, allDay: allDay,
			includeCalendar: start != nil && end != nil,
			sourceQuote:     quote,
		})
		if len(rows) >= 30 {
			break
		}
	}
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	for _, r := range rows {
		if _, err := tx.Exec(ctx, `
			INSERT INTO meeting_todo_drafts(
				id, org_id, meeting_id, doc_id, title, description, location,
				assignee_id, assignee_raw, due_text, start_at, end_at, all_day, include_calendar,
				source_quote, extraction_batch, created_by
			) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
			uuid.NewString(), m.OrgID, meetingID, docID, r.title, r.desc, r.location,
			r.assigneeID, r.assigneeRaw, r.dueText, r.start, r.end, r.allDay, r.includeCalendar,
			r.sourceQuote, batch, m.CreatedBy); err != nil {
			return err
		}
	}
	if _, err := tx.Exec(ctx, `
		UPDATE meeting_minutes SET todos_extract_status='done', todos_extract_error='', todos_extracted_at=now()
		WHERE meeting_id=$1`, meetingID); err != nil {
		return err
	}
	if err := tx.Commit(ctx); err != nil {
		return err
	}
	s.broadcastMeetingTodoDrafts(ctx, meetingID)
	return nil
}

func weekdayCN(t time.Time) string {
	return "周" + []string{"日", "一", "二", "三", "四", "五", "六"}[int(t.Weekday())]
}

func scanMeetingTodoDraft(row pgx.Row) (MeetingTodoDraft, error) {
	var d MeetingTodoDraft
	var docID, assigneeID, todoID, eventID string
	err := row.Scan(
		&d.ID, &d.OrgID, &d.MeetingID, &docID, &d.Title, &d.Description, &d.Location,
		&assigneeID, &d.AssigneeRaw, &d.DueText, &d.StartAt, &d.EndAt, &d.AllDay, &d.IncludeCalendar,
		&d.SourceQuote, &d.State, &todoID, &eventID, &d.ConfirmedAt, &d.CreatedAt, &d.UpdatedAt,
	)
	if docID != "" {
		d.DocID = &docID
	}
	if assigneeID != "" {
		d.AssigneeID = &assigneeID
	}
	if todoID != "" {
		d.TodoID = &todoID
	}
	if eventID != "" {
		d.EventID = &eventID
	}
	return d, err
}

const meetingTodoDraftSelect = `
	SELECT d.id::text, d.org_id::text, d.meeting_id::text, COALESCE(d.doc_id::text, ''),
	       d.title, d.description, d.location, COALESCE(d.assignee_id::text, ''), d.assignee_raw,
	       d.due_text, d.start_at, d.end_at, d.all_day, d.include_calendar, d.source_quote,
	       d.state, COALESCE(d.todo_id::text, ''), COALESCE(d.event_id::text, ''),
	       d.confirmed_at, d.created_at, d.updated_at
	FROM meeting_todo_drafts d`

func (s *Server) loadMeetingTodoDrafts(ctx context.Context, meetingID string) ([]MeetingTodoDraft, error) {
	rows, err := s.DB.Query(ctx, meetingTodoDraftSelect+`
		WHERE d.meeting_id=$1
		ORDER BY CASE WHEN d.state='pending' THEN 0 ELSE 1 END, d.created_at ASC, d.id ASC`, meetingID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	drafts := []MeetingTodoDraft{}
	userCache := map[string]*UserInfo{}
	for rows.Next() {
		d, err := scanMeetingTodoDraft(rows)
		if err != nil {
			return nil, err
		}
		if d.AssigneeID != nil {
			id := *d.AssigneeID
			u, ok := userCache[id]
			if !ok {
				u, _ = s.loadUser(ctx, id)
				userCache[id] = u
			}
			d.Assignee = u
		}
		drafts = append(drafts, d)
	}
	return drafts, rows.Err()
}

func (s *Server) handleGetMeetingTodoDrafts(w http.ResponseWriter, r *http.Request) {
	meetingID := r.PathValue("id")
	if !validUUID(meetingID) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	u := currentUser(r)
	o := currentOrg(r)
	ctx := r.Context()
	m, _, canManage, err := s.getMeetingTodoAccess(ctx, meetingID, o.ID, u.ID)
	if errors.Is(err, pgx.ErrNoRows) || m == nil {
		writeErr(w, http.StatusNotFound, "会议不存在")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询会议失败")
		return
	}
	resp := MeetingTodoDraftsResponse{CanManage: canManage, Drafts: []MeetingTodoDraft{}}
	_ = s.DB.QueryRow(ctx, `SELECT COALESCE(todos_extract_status,''), COALESCE(todos_extract_error,'') FROM meeting_minutes WHERE meeting_id=$1`, meetingID).
		Scan(&resp.Status, &resp.Error)
	resp.Extracted = resp.Status == "done"
	if canManage {
		drafts, err := s.loadMeetingTodoDrafts(ctx, meetingID)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "查询候选待办失败")
			return
		}
		resp.Drafts = drafts
	}
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handleExtractMeetingTodoDrafts(w http.ResponseWriter, r *http.Request) {
	meetingID := r.PathValue("id")
	if !validUUID(meetingID) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	u := currentUser(r)
	o := currentOrg(r)
	ctx := r.Context()
	_, _, canManage, err := s.getMeetingTodoAccess(ctx, meetingID, o.ID, u.ID)
	if errors.Is(err, pgx.ErrNoRows) {
		writeErr(w, http.StatusNotFound, "会议不存在")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询会议失败")
		return
	}
	if !canManage {
		writeErr(w, http.StatusForbidden, "只有会议发起人可以识别待办")
		return
	}
	s.triggerMeetingTodoExtraction(meetingID)
	writeJSON(w, http.StatusAccepted, map[string]any{"ok": true})
}

type meetingTodoDraftInput struct {
	Title           string `json:"title"`
	Description     string `json:"description"`
	Location        string `json:"location"`
	AssigneeID      string `json:"assignee_id"`
	StartAt         string `json:"start_at"`
	EndAt           string `json:"end_at"`
	AllDay          bool   `json:"all_day"`
	IncludeCalendar bool   `json:"include_calendar"`
}

func (s *Server) handleUpdateMeetingTodoDraft(w http.ResponseWriter, r *http.Request) {
	meetingID := r.PathValue("id")
	draftID := r.PathValue("draftId")
	if !validUUID(meetingID) || !validUUID(draftID) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	u := currentUser(r)
	o := currentOrg(r)
	ctx := r.Context()
	_, _, canManage, err := s.getMeetingTodoAccess(ctx, meetingID, o.ID, u.ID)
	if errors.Is(err, pgx.ErrNoRows) {
		writeErr(w, http.StatusNotFound, "会议不存在")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询会议失败")
		return
	}
	if !canManage {
		writeErr(w, http.StatusForbidden, "只有会议发起人可以维护待办候选")
		return
	}
	var in meetingTodoDraftInput
	if err := decodeJSON(r, &in); err != nil {
		writeErr(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	title := strings.TrimSpace(in.Title)
	if title == "" {
		writeErr(w, http.StatusBadRequest, "待办标题不能为空")
		return
	}
	if utf8.RuneCountInString(title) > 120 {
		writeErr(w, http.StatusBadRequest, "标题不能超过 120 字")
		return
	}
	desc := strings.TrimSpace(in.Description)
	if utf8.RuneCountInString(desc) > 1000 {
		writeErr(w, http.StatusBadRequest, "简述不能超过 1000 字")
		return
	}
	location := strings.TrimSpace(in.Location)
	if utf8.RuneCountInString(location) > 200 {
		writeErr(w, http.StatusBadRequest, "地点不能超过 200 字")
		return
	}
	assigneeID, err := s.normalizeTodoAssignee(ctx, o.ID, in.AssigneeID)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	var start, end *time.Time
	startRaw, endRaw := strings.TrimSpace(in.StartAt), strings.TrimSpace(in.EndAt)
	if startRaw != "" || endRaw != "" {
		if startRaw == "" || endRaw == "" {
			writeErr(w, http.StatusBadRequest, "开始和结束时间必须同时填写")
			return
		}
		st, err1 := time.Parse(time.RFC3339, startRaw)
		et, err2 := time.Parse(time.RFC3339, endRaw)
		if err1 != nil || err2 != nil {
			writeErr(w, http.StatusBadRequest, "时间格式无效")
			return
		}
		if !et.After(st) {
			writeErr(w, http.StatusBadRequest, "结束时间必须晚于开始时间")
			return
		}
		if et.Sub(st) > 366*24*time.Hour {
			writeErr(w, http.StatusBadRequest, "日程时长不能超过 366 天")
			return
		}
		start, end = &st, &et
	}
	includeCalendar := in.IncludeCalendar && start != nil && end != nil
	var state string
	err = s.DB.QueryRow(ctx, `SELECT state FROM meeting_todo_drafts WHERE id=$1 AND meeting_id=$2`, draftID, meetingID).Scan(&state)
	if errors.Is(err, pgx.ErrNoRows) {
		writeErr(w, http.StatusNotFound, "候选待办不存在")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询候选待办失败")
		return
	}
	if state != "pending" {
		writeErr(w, http.StatusBadRequest, "已同步的待办不能再修改候选")
		return
	}
	if _, err := s.DB.Exec(ctx, `
		UPDATE meeting_todo_drafts
		SET title=$3, description=$4, location=$5, assignee_id=$6, start_at=$7, end_at=$8,
		    all_day=$9, include_calendar=$10, updated_at=now()
		WHERE id=$1 AND meeting_id=$2 AND state='pending'`,
		draftID, meetingID, title, desc, location, assigneeID, start, end, in.AllDay, includeCalendar); err != nil {
		writeErr(w, http.StatusInternalServerError, "保存候选待办失败")
		return
	}
	draft, err := scanMeetingTodoDraft(s.DB.QueryRow(ctx, meetingTodoDraftSelect+` WHERE d.id=$1 AND d.meeting_id=$2`, draftID, meetingID))
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取候选待办失败")
		return
	}
	if draft.AssigneeID != nil {
		draft.Assignee, _ = s.loadUser(ctx, *draft.AssigneeID)
	}
	writeJSON(w, http.StatusOK, draft)
}

func (s *Server) handleDeleteMeetingTodoDraft(w http.ResponseWriter, r *http.Request) {
	meetingID := r.PathValue("id")
	draftID := r.PathValue("draftId")
	if !validUUID(meetingID) || !validUUID(draftID) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	u := currentUser(r)
	o := currentOrg(r)
	ctx := r.Context()
	_, _, canManage, err := s.getMeetingTodoAccess(ctx, meetingID, o.ID, u.ID)
	if errors.Is(err, pgx.ErrNoRows) {
		writeErr(w, http.StatusNotFound, "会议不存在")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询会议失败")
		return
	}
	if !canManage {
		writeErr(w, http.StatusForbidden, "只有会议发起人可以删除待办候选")
		return
	}
	var state string
	err = s.DB.QueryRow(ctx, `SELECT state FROM meeting_todo_drafts WHERE id=$1 AND meeting_id=$2`, draftID, meetingID).Scan(&state)
	if errors.Is(err, pgx.ErrNoRows) {
		writeErr(w, http.StatusNotFound, "候选待办不存在")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询候选待办失败")
		return
	}
	if state != "pending" {
		writeErr(w, http.StatusBadRequest, "已同步的待办请在待办列表中删除")
		return
	}
	if _, err := s.DB.Exec(ctx, `DELETE FROM meeting_todo_drafts WHERE id=$1 AND meeting_id=$2 AND state='pending'`, draftID, meetingID); err != nil {
		writeErr(w, http.StatusInternalServerError, "删除候选待办失败")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleConfirmMeetingTodoDrafts(w http.ResponseWriter, r *http.Request) {
	meetingID := r.PathValue("id")
	if !validUUID(meetingID) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	u := currentUser(r)
	o := currentOrg(r)
	ctx := r.Context()
	_, _, canManage, err := s.getMeetingTodoAccess(ctx, meetingID, o.ID, u.ID)
	if errors.Is(err, pgx.ErrNoRows) {
		writeErr(w, http.StatusNotFound, "会议不存在")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询会议失败")
		return
	}
	if !canManage {
		writeErr(w, http.StatusForbidden, "只有会议发起人可以确认待办")
		return
	}
	var req struct {
		IDs []string `json:"ids"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	seen := map[string]bool{}
	ids := []string{}
	for _, raw := range req.IDs {
		id := strings.TrimSpace(raw)
		if id == "" || seen[id] || !validUUID(id) {
			continue
		}
		seen[id] = true
		ids = append(ids, id)
		if len(ids) > 100 {
			break
		}
	}
	if len(ids) == 0 {
		writeErr(w, http.StatusBadRequest, "请选择要确认的待办")
		return
	}
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "确认待办失败")
		return
	}
	defer tx.Rollback(ctx)
	type createdRef struct {
		draft     MeetingTodoDraft
		todoID    string
		eventID   string
		assignee  *string
		title     string
		eventData map[string]any
	}
	created := []createdRef{}
	for _, draftID := range ids {
		d, err := scanMeetingTodoDraft(tx.QueryRow(ctx, meetingTodoDraftSelect+` WHERE d.id=$1 AND d.meeting_id=$2 AND d.state='pending' FOR UPDATE`, draftID, meetingID))
		if errors.Is(err, pgx.ErrNoRows) {
			writeErr(w, http.StatusBadRequest, "候选待办不存在或已处理")
			return
		}
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "查询候选待办失败")
			return
		}
		todoID := uuid.NewString()
		var dueAt *time.Time
		if d.EndAt != nil {
			dueAt = d.EndAt
		} else if d.StartAt != nil {
			dueAt = d.StartAt
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO todos(id, org_id, created_by, assignee_id, title, description, due_at, due_all_day, priority, status, source_type, source_id, source_key)
			VALUES($1,$2,$3,$4,$5,$6,$7,$8,'normal','open','meeting',$9,$10)`,
			todoID, o.ID, u.ID, d.AssigneeID, d.Title, d.Description, dueAt, d.AllDay, meetingID, d.ID); err != nil {
			writeErr(w, http.StatusInternalServerError, "创建待办失败")
			return
		}
		eventID := ""
		var eventPayload map[string]any
		if d.IncludeCalendar && d.AssigneeID != nil && d.StartAt != nil && d.EndAt != nil {
			eventID = uuid.NewString()
			if _, err := tx.Exec(ctx, `
				INSERT INTO calendar_events(id, org_id, created_by, title, description, location, start_at, end_at, all_day, reminder_offset_minutes, color, source_type, source_id, source_key)
				VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,15,'blue','meeting_todo',$10,$11)`,
				eventID, o.ID, *d.AssigneeID, d.Title, d.Description, d.Location, d.StartAt, d.EndAt, d.AllDay, todoID, d.ID); err != nil {
				writeErr(w, http.StatusInternalServerError, "创建日程失败")
				return
			}
			if *d.AssigneeID != u.ID {
				if _, err := tx.Exec(ctx, `INSERT INTO calendar_event_participants(event_id, user_id) VALUES($1,$2) ON CONFLICT DO NOTHING`, eventID, u.ID); err != nil {
					writeErr(w, http.StatusInternalServerError, "保存日程参与人失败")
					return
				}
			}
			eventPayload = map[string]any{"event_id": eventID, "action": "created", "title": d.Title, "invited_user_ids": []string{}}
		}
		var eventIDPtr *string
		if eventID != "" {
			eventIDPtr = &eventID
		}
		if _, err := tx.Exec(ctx, `
			UPDATE meeting_todo_drafts
			SET state='confirmed', todo_id=$3, event_id=$4, confirmed_by=$5, confirmed_at=now(), updated_at=now()
			WHERE id=$1 AND meeting_id=$2`,
			d.ID, meetingID, todoID, eventIDPtr, u.ID); err != nil {
			writeErr(w, http.StatusInternalServerError, "更新候选待办状态失败")
			return
		}
		created = append(created, createdRef{draft: d, todoID: todoID, eventID: eventID, assignee: d.AssigneeID, title: d.Title, eventData: eventPayload})
	}
	if err := tx.Commit(ctx); err != nil {
		writeErr(w, http.StatusInternalServerError, "确认待办失败")
		return
	}
	todoIDs := make([]string, 0, len(created))
	eventIDs := make([]string, 0, len(created))
	for _, c := range created {
		todoIDs = append(todoIDs, c.todoID)
		if c.eventID != "" {
			eventIDs = append(eventIDs, c.eventID)
		}
		aud := []string{u.ID}
		if c.assignee != nil {
			aud = append(aud, *c.assignee)
		}
		s.Hub.Broadcast(o.ID, dedupeStringIDs(aud), realtime.Event{Type: "todo.changed", Data: map[string]any{"todo_id": c.todoID, "action": "created"}})
		if c.assignee != nil && *c.assignee != u.ID {
			s.Hub.Broadcast(o.ID, []string{*c.assignee}, realtime.Event{Type: "todo.assigned", Data: map[string]any{
				"id": c.todoID, "title": c.title, "assignee_id": *c.assignee, "created_by": u.ID,
			}})
		}
		if c.eventData != nil {
			s.Hub.Broadcast(o.ID, dedupeStringIDs(aud), realtime.Event{Type: "calendar.changed", Data: c.eventData})
		}
	}
	s.broadcastMeetingTodoDrafts(ctx, meetingID)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "confirmed": len(created), "todo_ids": todoIDs, "event_ids": eventIDs})
}
