package api

import (
	"context"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"etone/server/internal/ai"
	"etone/server/internal/realtime"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

type MeetingSegment struct {
	ID          string     `json:"id"`
	MeetingID   string     `json:"meeting_id"`
	UserID      string     `json:"user_id"`
	SpeakerName string     `json:"speaker_name"`
	Text        string     `json:"text"`
	StartedAt   *time.Time `json:"started_at,omitempty"`
	EndedAt     *time.Time `json:"ended_at,omitempty"`
	CreatedAt   time.Time  `json:"created_at"`
}

type MeetingMinutes struct {
	MeetingID       string           `json:"meeting_id"`
	Status          string           `json:"status"`
	Summary         string           `json:"summary"`
	Error           string           `json:"error"`
	Model           string           `json:"model"`
	SummarizedCount int              `json:"summarized_segment_count,omitempty"`
	Segments        []MeetingSegment `json:"segments"`
	UpdatedAt       *time.Time       `json:"updated_at,omitempty"`
}

type meetingOwner struct {
	ID             string
	OrgID          string
	ConversationID string
	Title          string
	CreatedBy      string
	Status         string
	CreatedAt      time.Time
}

func (s *Server) loadMeetingOwner(ctx context.Context, meetingID string) (*meetingOwner, error) {
	var m meetingOwner
	err := s.DB.QueryRow(ctx, `
		SELECT id, org_id, conversation_id, title, created_by, status, created_at FROM meetings WHERE id = $1`, meetingID).
		Scan(&m.ID, &m.OrgID, &m.ConversationID, &m.Title, &m.CreatedBy, &m.Status, &m.CreatedAt)
	if err != nil {
		return nil, err
	}
	return &m, nil
}

// meetingAudienceIDs returns everyone who should receive live meeting events:
// members of the base conversation plus every invited/joined participant
// (which can include people outside that conversation for ad-hoc meetings).
func (s *Server) meetingAudienceIDs(ctx context.Context, meetingID, conversationID string) []string {
	seen := map[string]bool{}
	ids := []string{}
	add := func(id string) {
		if id != "" && !seen[id] {
			seen[id] = true
			ids = append(ids, id)
		}
	}
	if rows, err := s.DB.Query(ctx, `SELECT user_id FROM conversation_members WHERE conversation_id = $1`, conversationID); err == nil {
		for rows.Next() {
			var id string
			if rows.Scan(&id) == nil {
				add(id)
			}
		}
		rows.Close()
	}
	if rows, err := s.DB.Query(ctx, `SELECT user_id FROM meeting_participants WHERE meeting_id = $1`, meetingID); err == nil {
		for rows.Next() {
			var id string
			if rows.Scan(&id) == nil {
				add(id)
			}
		}
		rows.Close()
	}
	var createdBy string
	if err := s.DB.QueryRow(ctx, `SELECT created_by FROM meetings WHERE id = $1`, meetingID).Scan(&createdBy); err == nil {
		add(createdBy)
	}
	return ids
}

func (s *Server) beginMeetingASR(meetingID string) {
	s.asrActiveMu.Lock()
	if s.asrActive == nil {
		s.asrActive = map[string]int{}
	}
	s.asrActive[meetingID]++
	s.asrActiveMu.Unlock()
}

// endMeetingASR decrements the in-flight counter and returns how many uploads
// remain for this meeting.
func (s *Server) endMeetingASR(meetingID string) int {
	s.asrActiveMu.Lock()
	defer s.asrActiveMu.Unlock()
	n := s.asrActive[meetingID] - 1
	if n <= 0 {
		delete(s.asrActive, meetingID)
		return 0
	}
	s.asrActive[meetingID] = n
	return n
}

func (s *Server) meetingASRActiveCount(meetingID string) int {
	s.asrActiveMu.Lock()
	defer s.asrActiveMu.Unlock()
	return s.asrActive[meetingID]
}

func meetingSummaryInterval() time.Duration {
	if v := strings.TrimSpace(os.Getenv("ETONE_MEETING_SUMMARY_INTERVAL_SECONDS")); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n >= 1 {
			return time.Duration(n) * time.Second
		}
	}
	return 20 * time.Second
}

func (s *Server) handleUploadMeetingAudio(w http.ResponseWriter, r *http.Request) {
	meetingID := r.PathValue("id")
	if !validUUID(meetingID) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	o := currentOrg(r)
	u := currentUser(r)
	ctx := r.Context()
	m, err := s.loadMeetingOwner(ctx, meetingID)
	if err == pgx.ErrNoRows || (err == nil && m.OrgID != o.ID) {
		writeErr(w, http.StatusNotFound, "会议不存在")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询会议失败")
		return
	}
	aiCfg := ai.Load(ctx, s.DB, s.DataDir)
	if !aiCfg.ASRReady() {
		writeErr(w, http.StatusBadRequest, "语音识别服务尚未就绪")
		return
	}
	// Track in-flight transcription so the final summary/doc update only runs
	// once, after the last queued audio chunk of an ended meeting is processed.
	s.beginMeetingASR(meetingID)
	defer func() {
		if s.endMeetingASR(meetingID) != 0 {
			return
		}
		// Re-check the current status from the DB: the meeting may have ended
		// while this final chunk was being transcribed (m.Status is a snapshot
		// taken when the request started).
		var currentStatus string
		if err := s.DB.QueryRow(context.Background(), `SELECT status FROM meetings WHERE id = $1`, meetingID).Scan(&currentStatus); err == nil && currentStatus == "ended" {
			s.scheduleMeetingSummary(meetingID, time.Second)
		}
	}()
	r.Body = http.MaxBytesReader(w, r.Body, 200<<20)
	if err := r.ParseMultipartForm(16 << 20); err != nil {
		writeErr(w, http.StatusBadRequest, "上传音频失败：格式错误或文件过大")
		return
	}
	file, header, err := r.FormFile("audio")
	if err != nil {
		writeErr(w, http.StatusBadRequest, "缺少音频文件")
		return
	}
	defer file.Close()
	tmpDir, err := os.MkdirTemp("", "etone-meeting-audio-*")
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "处理音频失败")
		return
	}
	defer os.RemoveAll(tmpDir)
	ext := ".webm"
	if strings.Contains(header.Filename, ".mp4") {
		ext = ".mp4"
	} else if strings.Contains(header.Filename, ".wav") {
		ext = ".wav"
	} else if strings.Contains(header.Filename, ".ogg") {
		ext = ".ogg"
	}
	audioPath := filepath.Join(tmpDir, "audio"+ext)
	out, err := os.Create(audioPath)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "处理音频失败")
		return
	}
	if _, err := io.Copy(out, file); err != nil {
		out.Close()
		writeErr(w, http.StatusInternalServerError, "保存音频失败")
		return
	}
	out.Close()
	contentType := header.Header.Get("Content-Type")
	if contentType == "" {
		contentType = r.FormValue("mime")
	}
	var startedAt, endedAt *time.Time
	if v := strings.TrimSpace(r.FormValue("started_at")); v != "" {
		if t, err := time.Parse(time.RFC3339Nano, v); err == nil {
			startedAt = &t
		}
	}
	if v := strings.TrimSpace(r.FormValue("ended_at")); v != "" {
		if t, err := time.Parse(time.RFC3339Nano, v); err == nil {
			endedAt = &t
		}
	}
	// Server-side VAD: drop silent or stationary-noise chunks before invoking
	// local or paid external ASR, so ambient noise never consumes quota.
	if speech, checked := wavHasSpeech(audioPath); checked && !speech {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "skipped": true, "reason": "silence"})
		return
	}
	asrCtx, cancel := context.WithTimeout(ctx, 150*time.Second)
	defer cancel()
	text, err := aiCfg.Transcribe(asrCtx, audioPath, contentType)
	if err != nil {
		log.Printf("meeting asr failed: %v", err)
		msg := "语音识别暂时不可用，请稍后重试"
		if aiCfg.ASRProvider == "http" || aiCfg.ASRProvider == "qwen" || aiCfg.ASRProvider == "sensevoice" {
			if e := strings.TrimSpace(err.Error()); e != "" {
				msg = e
			}
		}
		writeErr(w, http.StatusBadGateway, msg)
		return
	}
	text = strings.TrimSpace(text)
	if text == "" || isWhisperNoise(text) {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "skipped": true})
		return
	}
	seg := MeetingSegment{
		ID: uuid.NewString(), MeetingID: meetingID, UserID: u.ID, SpeakerName: u.DisplayName,
		Text: text, StartedAt: startedAt, EndedAt: endedAt, CreatedAt: time.Now(),
	}
	if _, err := s.DB.Exec(ctx, `
		INSERT INTO meeting_segments(id, meeting_id, org_id, user_id, speaker_name, text, started_at, ended_at)
		VALUES($1, $2, $3, $4, $5, $6, $7, $8)`,
		seg.ID, meetingID, o.ID, u.ID, u.DisplayName, text, startedAt, endedAt); err != nil {
		writeErr(w, http.StatusInternalServerError, "保存会议记录失败")
		return
	}
	s.Hub.Broadcast(o.ID, s.meetingAudienceIDs(ctx, meetingID, m.ConversationID), realtime.Event{Type: "meeting.transcript", Data: map[string]any{
		"meeting_id": meetingID, "segment": seg,
	}})
	var currentStatus string
	_ = s.DB.QueryRow(ctx, `SELECT status FROM meetings WHERE id = $1`, meetingID).Scan(&currentStatus)
	if currentStatus == "active" && aiCfg.LLMReady() {
		s.scheduleIncrementalSummary(meetingID)
	}
	writeJSON(w, http.StatusCreated, seg)
}

func truncateRunes(s string, max int) string {
	r := []rune(s)
	if len(r) <= max {
		return s
	}
	return string(r[:max]) + "…"
}

var whisperHallucinationRe = regexp.MustCompile(`(?i)(字幕\s*(由|by|制作|提供|翻譯|翻译|組|组)|索兰娅|貝爾|贝尔.*字幕|请不吝点赞|订阅.*频道|明镜与点点|谢谢观看|感谢观看|amara\.org|字幕製作)`)

func isWhisperNoise(text string) bool {
	t := strings.TrimSpace(strings.ToLower(text))
	t = strings.Trim(t, "[]()（）.。 ")
	switch t {
	case "", "blank_audio", "silence", "music", "no speech", "inaudible", "sound", "background noise":
		return true
	}
	if len([]rune(text)) <= 40 && whisperHallucinationRe.MatchString(text) {
		return true
	}
	return false
}

func (s *Server) handleGetMeetingMinutes(w http.ResponseWriter, r *http.Request) {
	meetingID := r.PathValue("id")
	if !validUUID(meetingID) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	ctx := r.Context()
	o := currentOrg(r)
	m, err := s.loadMeetingOwner(ctx, meetingID)
	if err == pgx.ErrNoRows || (err == nil && m.OrgID != o.ID) {
		writeErr(w, http.StatusNotFound, "会议不存在")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询会议失败")
		return
	}
	minutes := MeetingMinutes{MeetingID: meetingID, Status: "none", Segments: []MeetingSegment{}}
	var updatedAt time.Time
	err = s.DB.QueryRow(ctx, `SELECT status, summary, error, model, summarized_segment_count, updated_at FROM meeting_minutes WHERE meeting_id = $1`, meetingID).
		Scan(&minutes.Status, &minutes.Summary, &minutes.Error, &minutes.Model, &minutes.SummarizedCount, &updatedAt)
	if err == nil {
		minutes.UpdatedAt = &updatedAt
	} else if err != pgx.ErrNoRows {
		writeErr(w, http.StatusInternalServerError, "查询会议记录失败")
		return
	}
	rows, err := s.DB.Query(ctx, `
		SELECT id, meeting_id, user_id, speaker_name, text, started_at, ended_at, created_at
		FROM meeting_segments WHERE meeting_id = $1
		ORDER BY COALESCE(started_at, created_at) ASC, created_at ASC`, meetingID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询会议记录失败")
		return
	}
	defer rows.Close()
	for rows.Next() {
		var seg MeetingSegment
		if err := rows.Scan(&seg.ID, &seg.MeetingID, &seg.UserID, &seg.SpeakerName, &seg.Text, &seg.StartedAt, &seg.EndedAt, &seg.CreatedAt); err != nil {
			writeErr(w, http.StatusInternalServerError, "查询会议记录失败")
			return
		}
		minutes.Segments = append(minutes.Segments, seg)
	}
	writeJSON(w, http.StatusOK, minutes)
}

func (s *Server) handleGenerateMeetingSummary(w http.ResponseWriter, r *http.Request) {
	meetingID := r.PathValue("id")
	if !validUUID(meetingID) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	ctx := r.Context()
	o := currentOrg(r)
	m, err := s.loadMeetingOwner(ctx, meetingID)
	if err == pgx.ErrNoRows || (err == nil && m.OrgID != o.ID) {
		writeErr(w, http.StatusNotFound, "会议不存在")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询会议失败")
		return
	}
	go s.generateMeetingSummaryForce(context.Background(), meetingID, true)
	writeJSON(w, http.StatusAccepted, map[string]any{"ok": true})
}

func (s *Server) loadMeetingSegments(ctx context.Context, meetingID string) ([]MeetingSegment, error) {
	rows, err := s.DB.Query(ctx, `
		SELECT id, meeting_id, user_id, speaker_name, text, started_at, ended_at, created_at
		FROM meeting_segments WHERE meeting_id = $1
		ORDER BY COALESCE(started_at, created_at) ASC, created_at ASC`, meetingID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	segs := []MeetingSegment{}
	for rows.Next() {
		var seg MeetingSegment
		if err := rows.Scan(&seg.ID, &seg.MeetingID, &seg.UserID, &seg.SpeakerName, &seg.Text, &seg.StartedAt, &seg.EndedAt, &seg.CreatedAt); err != nil {
			return nil, err
		}
		segs = append(segs, seg)
	}
	return segs, rows.Err()
}

func formatTranscript(segs []MeetingSegment, maxRunes int) string {
	return formatTranscriptWindow(segs, maxRunes, false)
}

// formatTranscriptWindow joins speaker-labelled transcript lines. When the
// transcript is longer than maxRunes, keep both the beginning and the end so
// late important items are not silently dropped (losing only the middle).
func formatTranscriptWindow(segs []MeetingSegment, maxRunes int, keepTail bool) string {
	lines := make([]string, 0, len(segs))
	total := 0
	for _, seg := range segs {
		line := seg.SpeakerName + "：" + strings.TrimSpace(seg.Text)
		if seg.StartedAt != nil {
			line = "[" + seg.StartedAt.Local().Format("15:04:05") + "] " + line
		}
		if strings.TrimSpace(seg.Text) == "" {
			continue
		}
		lines = append(lines, line)
		total += len([]rune(line)) + 1
	}
	if maxRunes <= 0 || total <= maxRunes {
		return strings.Join(lines, "\n")
	}
	if !keepTail {
		out := []string{}
		used := 0
		for _, line := range lines {
			l := len([]rune(line)) + 1
			if used+l > maxRunes {
				if len(out) == 0 {
					out = append(out, truncateRunes(line, maxRunes))
				}
				break
			}
			out = append(out, line)
			used += l
		}
		return strings.Join(out, "\n")
	}
	// Keep head and tail, omitting only the middle portion.
	headBudget := maxRunes * 2 / 5
	tailBudget := maxRunes - headBudget - 8
	head := []string{}
	headUsed := 0
	headEnd := 0
	for i, line := range lines {
		l := len([]rune(line)) + 1
		if headUsed+l > headBudget {
			break
		}
		head = append(head, line)
		headUsed += l
		headEnd = i + 1
	}
	tail := []string{}
	tailUsed := 0
	for i := len(lines) - 1; i >= headEnd; i-- {
		l := len([]rune(lines[i])) + 1
		if tailUsed+l > tailBudget {
			break
		}
		tail = append(tail, lines[i])
		tailUsed += l
	}
	for i, j := 0, len(tail)-1; i < j; i, j = i+1, j-1 {
		tail[i], tail[j] = tail[j], tail[i]
	}
	out := append(head, "……（中间部分发言略）……")
	out = append(out, tail...)
	return strings.Join(out, "\n")
}

func (s *Server) scheduleMeetingSummary(meetingID string, delay time.Duration) {
	s.summaryMu.Lock()
	defer s.summaryMu.Unlock()
	if t, ok := s.summaryTimers[meetingID]; ok {
		t.Stop()
	}
	s.summaryTimers[meetingID] = time.AfterFunc(delay, func() {
		s.summaryMu.Lock()
		delete(s.summaryTimers, meetingID)
		s.summaryMu.Unlock()
		s.generateMeetingSummary(context.Background(), meetingID)
	})
}

func (s *Server) cancelIncrementalSummary(meetingID string) {
	s.incrementalMu.Lock()
	if t, ok := s.incrementalTimers[meetingID]; ok {
		t.Stop()
		delete(s.incrementalTimers, meetingID)
	}
	s.incrementalMu.Unlock()
}

func (s *Server) scheduleIncrementalSummary(meetingID string) {
	delay := meetingSummaryInterval()
	s.incrementalMu.Lock()
	defer s.incrementalMu.Unlock()
	if s.incrementalTimers == nil {
		s.incrementalTimers = map[string]*time.Timer{}
	}
	if _, exists := s.incrementalTimers[meetingID]; exists {
		return
	}
	s.incrementalTimers[meetingID] = time.AfterFunc(delay, func() {
		s.incrementalMu.Lock()
		delete(s.incrementalTimers, meetingID)
		s.incrementalMu.Unlock()
		s.runIncrementalSummary(meetingID)
	})
}

func (s *Server) tryBeginSummary(meetingID string) bool {
	s.summaryRunMu.Lock()
	defer s.summaryRunMu.Unlock()
	if s.summaryBusy == nil {
		s.summaryBusy = map[string]bool{}
	}
	if s.summaryBusy[meetingID] {
		return false
	}
	s.summaryBusy[meetingID] = true
	return true
}

func (s *Server) endSummaryRun(meetingID string) {
	s.summaryRunMu.Lock()
	delete(s.summaryBusy, meetingID)
	s.summaryRunMu.Unlock()
}

func (s *Server) runIncrementalSummary(meetingID string) {
	if !s.tryBeginSummary(meetingID) {
		s.scheduleIncrementalSummary(meetingID)
		return
	}
	defer s.endSummaryRun(meetingID)
	s.generateIncrementalSummary(context.Background(), meetingID)
}

func (s *Server) generatedMinutesState(ctx context.Context, meetingID string) (status, summary, model string, count, finalizedCount int) {
	err := s.DB.QueryRow(ctx, `SELECT status, summary, model, summarized_segment_count, finalized_segment_count FROM meeting_minutes WHERE meeting_id = $1`, meetingID).
		Scan(&status, &summary, &model, &count, &finalizedCount)
	if err != nil {
		return "none", "", "", 0, 0
	}
	return
}

func (s *Server) upsertMinutes(ctx context.Context, orgID, meetingID, status, summary, errMsg, model string, count int) error {
	_, err := s.DB.Exec(ctx, `
		INSERT INTO meeting_minutes(meeting_id, org_id, status, summary, error, model, summarized_segment_count, updated_at)
		VALUES($1, $2, $3, $4, $5, $6, $7, now())
		ON CONFLICT (meeting_id) DO UPDATE SET status = $3, summary = $4, error = $5, model = $6,
			summarized_segment_count = $7, updated_at = now()`,
		meetingID, orgID, status, summary, errMsg, model, count)
	return err
}

func (s *Server) upsertFinalMinutes(ctx context.Context, orgID, meetingID, summary, model string, count int) error {
	_, err := s.DB.Exec(ctx, `
		INSERT INTO meeting_minutes(meeting_id, org_id, status, summary, error, model, summarized_segment_count, finalized_segment_count, updated_at)
		VALUES($1, $2, 'ready', $3, '', $4, $5, $5, now())
		ON CONFLICT (meeting_id) DO UPDATE SET status = 'ready', summary = $3, error = '', model = $4,
			summarized_segment_count = $5, finalized_segment_count = $5, updated_at = now()`,
		meetingID, orgID, summary, model, count)
	return err
}

func (s *Server) meetingSummaryContext(ctx context.Context, meetingID string, m *meetingOwner) ai.SummaryContext {
	sctx := ai.SummaryContext{MeetingTitle: m.Title}
	seen := map[string]bool{}
	add := func(name string) {
		name = strings.TrimSpace(name)
		if name != "" && !seen[name] {
			seen[name] = true
			sctx.Participants = append(sctx.Participants, name)
		}
	}
	if rows, err := s.DB.Query(ctx, `
		SELECT DISTINCT u.display_name
		FROM meeting_participants mp JOIN users u ON u.id = mp.user_id
		WHERE mp.meeting_id = $1 ORDER BY u.display_name`, meetingID); err == nil {
		for rows.Next() {
			var name string
			if rows.Scan(&name) == nil {
				add(name)
			}
		}
		rows.Close()
	}
	var creatorName string
	if err := s.DB.QueryRow(ctx, `SELECT display_name FROM users WHERE id = $1`, m.CreatedBy).Scan(&creatorName); err == nil {
		add(creatorName)
	}
	return sctx
}

func (s *Server) broadcastMeetingSummary(ctx context.Context, orgID, conversationID, meetingID, status, summary, errMsg, model string, incremental bool) {
	members := s.meetingAudienceIDs(ctx, meetingID, conversationID)
	if len(members) == 0 {
		return
	}
	s.Hub.Broadcast(orgID, members, realtime.Event{Type: "meeting.summary", Data: map[string]any{
		"meeting_id": meetingID, "status": status, "summary": summary, "error": errMsg, "model": model, "incremental": incremental,
	}})
}

// generateIncrementalSummary periodically folds only the new transcript lines
// into the existing short summary (low input/output tokens, low latency).
func (s *Server) generateIncrementalSummary(ctx context.Context, meetingID string) {
	m, err := s.loadMeetingOwner(ctx, meetingID)
	if err != nil || m.Status != "active" {
		return
	}
	aiCfg := ai.Load(ctx, s.DB, s.DataDir)
	if !aiCfg.LLMReady() {
		return
	}
	_, prevSummary, _, count, _ := s.generatedMinutesState(ctx, meetingID)
	segments, err := s.loadMeetingSegments(ctx, meetingID)
	if err != nil || len(segments) <= count {
		return
	}
	deltaSegs := segments[count:]
	deltaText := formatTranscriptWindow(deltaSegs, 6000, true)
	if strings.TrimSpace(deltaText) == "" {
		return
	}
	llmCtx, cancel := context.WithTimeout(ctx, 120*time.Second)
	defer cancel()
	next, err := aiCfg.SummarizeUpdate(llmCtx, prevSummary, deltaText, false, s.meetingSummaryContext(ctx, meetingID, m))
	if err != nil {
		log.Printf("meeting incremental summary failed: %v", err)
		if strings.TrimSpace(prevSummary) == "" {
			_ = s.upsertMinutes(ctx, m.OrgID, meetingID, "failed", "", err.Error(), aiCfg.LLMModel, count)
			s.broadcastMeetingSummary(ctx, m.OrgID, m.ConversationID, meetingID, "failed", "", err.Error(), aiCfg.LLMModel, true)
		}
		return
	}
	next = strings.TrimSpace(next)
	if next == "" {
		return
	}
	if err := s.upsertMinutes(ctx, m.OrgID, meetingID, "ready", next, "", aiCfg.LLMModel, len(segments)); err != nil {
		return
	}
	s.broadcastMeetingSummary(ctx, m.OrgID, m.ConversationID, meetingID, "ready", next, "", aiCfg.LLMModel, true)
	_, _, _ = s.ensureMeetingDoc(ctx, meetingID, next, "ready", false)
}

func (s *Server) generateMeetingSummary(ctx context.Context, meetingID string) {
	s.generateMeetingSummaryForce(ctx, meetingID, false)
}

// generateMeetingSummaryForce builds the complete summary from the entire
// transcript while preserving the existing summary as a baseline. It is used
// both for the final summary after a meeting ends (force=false) and for the
// manual "重新整理" action (force=true); neither path drops previously
// captured items, and no short-utterance heuristic skips important content.
func (s *Server) generateMeetingSummaryForce(ctx context.Context, meetingID string, force bool) {
	if !s.tryBeginSummary(meetingID) {
		if force {
			go func() {
				time.Sleep(2 * time.Second)
				s.generateMeetingSummaryForce(context.Background(), meetingID, true)
			}()
		} else {
			s.scheduleMeetingSummary(meetingID, 3*time.Second)
		}
		return
	}
	defer s.endSummaryRun(meetingID)

	m, err := s.loadMeetingOwner(ctx, meetingID)
	if err != nil {
		return
	}
	segments, err := s.loadMeetingSegments(ctx, meetingID)
	if err != nil {
		return
	}
	if len(segments) == 0 {
		_ = s.upsertMinutes(ctx, m.OrgID, meetingID, "empty", "", "", "", 0)
		s.broadcastMeetingSummary(ctx, m.OrgID, m.ConversationID, meetingID, "empty", "", "", "", false)
		return
	}
	_, prevSummary, prevModel, prevCount, prevFinalCount := s.generatedMinutesState(ctx, meetingID)
	if prevCount > len(segments) {
		prevCount = len(segments)
	}
	aiCfg := ai.Load(ctx, s.DB, s.DataDir)
	if !aiCfg.LLMReady() {
		_ = s.upsertMinutes(ctx, m.OrgID, meetingID, "no_llm", prevSummary, "未开启智能摘要，仅保留发言记录", prevModel, prevCount)
		s.broadcastMeetingSummary(ctx, m.OrgID, m.ConversationID, meetingID, "no_llm", prevSummary, "未开启智能摘要，仅保留发言记录", prevModel, false)
		s.finalizeMeetingDoc(ctx, meetingID, prevSummary, "no_llm")
		return
	}
	// A completed full rebuild for exactly this set of segments is already the
	// final result (e.g. the last audio chunk finished after the meeting ended).
	if !force && strings.TrimSpace(prevSummary) != "" && prevFinalCount > 0 && prevFinalCount == len(segments) {
		usedModel := prevModel
		if usedModel == "" {
			usedModel = aiCfg.LLMModel
		}
		s.broadcastMeetingSummary(ctx, m.OrgID, m.ConversationID, meetingID, "ready", prevSummary, "", usedModel, false)
		s.finalizeMeetingDoc(ctx, meetingID, prevSummary, "ready")
		return
	}
	fullText := formatTranscriptWindow(segments, 48000, true)
	llmCtx, cancel := context.WithTimeout(ctx, 180*time.Second)
	summary, err := aiCfg.SummarizeRebuild(llmCtx, prevSummary, fullText, s.meetingSummaryContext(ctx, meetingID, m))
	cancel()
	if err != nil {
		log.Printf("meeting summary rebuild failed: %v", err)
		if strings.TrimSpace(prevSummary) != "" {
			_ = s.upsertMinutes(ctx, m.OrgID, meetingID, "ready", prevSummary, err.Error(), prevModel, prevCount)
			s.broadcastMeetingSummary(ctx, m.OrgID, m.ConversationID, meetingID, "ready", prevSummary, err.Error(), prevModel, false)
			s.finalizeMeetingDoc(ctx, meetingID, prevSummary, "ready")
			return
		}
		_ = s.upsertMinutes(ctx, m.OrgID, meetingID, "failed", "", err.Error(), aiCfg.LLMModel, prevCount)
		s.broadcastMeetingSummary(ctx, m.OrgID, m.ConversationID, meetingID, "failed", "", err.Error(), aiCfg.LLMModel, false)
		s.finalizeMeetingDoc(ctx, meetingID, "", "failed")
		return
	}
	finalSummary := strings.TrimSpace(summary)
	if err := s.upsertFinalMinutes(ctx, m.OrgID, meetingID, finalSummary, aiCfg.LLMModel, len(segments)); err != nil {
		log.Printf("save meeting minutes failed: %v", err)
		return
	}
	s.broadcastMeetingSummary(ctx, m.OrgID, m.ConversationID, meetingID, "ready", finalSummary, "", aiCfg.LLMModel, false)
	s.finalizeMeetingDoc(ctx, meetingID, finalSummary, "ready")
	// One-time automatic structured extraction of candidate todos from the
	// final summary. It never writes todos directly; the meeting organizer
	// reviews/confirms candidates in the meeting document later.
	s.triggerMeetingTodoExtraction(meetingID)
}
