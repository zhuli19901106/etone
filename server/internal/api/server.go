package api

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"etone/server/internal/ai"
	"etone/server/internal/auth"
	"etone/server/internal/realtime"
	"etone/server/internal/storage"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

type Server struct {
	DB        *pgxpool.Pool
	Hub       *realtime.Hub
	Store     *storage.Store
	Secret    string
	MaxUpload int64
	WebDir    string
	DataDir   string

	summaryMu         sync.Mutex
	summaryTimers     map[string]*time.Timer
	summaryRunMu      sync.Mutex
	summaryBusy       map[string]bool
	incrementalMu     sync.Mutex
	incrementalTimers map[string]*time.Timer
	inviteMu          sync.Mutex
	inviteTimers      map[string]*time.Timer
	asrMu             sync.Mutex
	asrDownloads      map[string]*ASRDownloadState
	asrActiveMu       sync.Mutex
	asrActive         map[string]int
}

func NewServer(pool *pgxpool.Pool, hub *realtime.Hub, store *storage.Store, secret string, maxUpload int64, webDir, dataDir string) *Server {
	s := &Server{
		DB:                pool,
		Hub:               hub,
		Store:             store,
		Secret:            secret,
		MaxUpload:         maxUpload,
		WebDir:            webDir,
		DataDir:           dataDir,
		summaryTimers:     map[string]*time.Timer{},
		summaryBusy:       map[string]bool{},
		incrementalTimers: map[string]*time.Timer{},
		inviteTimers:      map[string]*time.Timer{},
		asrDownloads:      map[string]*ASRDownloadState{},
		asrActive:         map[string]int{},
	}
	s.startStatusSweeper()
	s.startCalendarReminderSweeper()
	go func() {
		ctx := context.Background()
		cfg := ai.Load(ctx, pool, dataDir)
		ai.WarmSenseVoice(ctx, cfg)
	}()
	return s
}

func parseToken(token, secret string) (string, error) {
	return auth.ParseToken(token, secret)
}

type ctxKey int

const (
	ctxKeyUser ctxKey = iota
	ctxKeyOrg
)

type UserStatus struct {
	Emoji     string     `json:"emoji"`
	Text      string     `json:"text"`
	ExpiresAt *time.Time `json:"expires_at,omitempty"`
}

type UserInfo struct {
	ID              string      `json:"id"`
	Username        string      `json:"username"`
	DisplayName     string      `json:"display_name"`
	AvatarColor     string      `json:"avatar_color"`
	IsPlatformAdmin bool        `json:"is_platform_admin"`
	IsSuperAdmin    bool        `json:"is_super_admin"`
	Status          *UserStatus `json:"status,omitempty"`
}

func activeUserStatus(emoji, text string, expiresAt *time.Time) *UserStatus {
	emoji = strings.TrimSpace(emoji)
	text = strings.TrimSpace(text)
	if text == "" {
		return nil
	}
	if expiresAt != nil && !expiresAt.After(time.Now()) {
		return nil
	}
	return &UserStatus{Emoji: emoji, Text: text, ExpiresAt: expiresAt}
}

type OrgInfo struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	IsPersonal bool   `json:"is_personal"`
	Role       string `json:"role"`
}

func currentUser(r *http.Request) *UserInfo {
	u, _ := r.Context().Value(ctxKeyUser).(*UserInfo)
	return u
}

func currentOrg(r *http.Request) *OrgInfo {
	o, _ := r.Context().Value(ctxKeyOrg).(*OrgInfo)
	return o
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": msg})
}

func decodeJSON(r *http.Request, v any) error {
	dec := json.NewDecoder(http.MaxBytesReader(nil, r.Body, 1<<20))
	return dec.Decode(v)
}

func validUUID(s string) bool {
	_, err := uuid.Parse(s)
	return err == nil
}

var usernameRe = regexp.MustCompile(`^[a-zA-Z0-9_.-]{3,32}$`)

func (s *Server) Router() http.Handler {
	mux := http.NewServeMux()

	mux.HandleFunc("GET /api/health", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "name": "etone"})
	})
	mux.HandleFunc("GET /api/config", s.handleClientConfig)
	mux.HandleFunc("POST /api/auth/register", s.handleRegister)
	mux.HandleFunc("POST /api/auth/login", s.handleLogin)
	mux.HandleFunc("GET /ws", s.handleWS)

	mux.HandleFunc("PATCH /api/me/profile", s.auth(s.handleUpdateMyProfile))
	mux.HandleFunc("PUT /api/me/status", s.auth(s.handleUpdateMyStatus))
	mux.HandleFunc("POST /api/me/password", s.auth(s.handleChangePassword))
	mux.HandleFunc("GET /api/me", s.auth(s.handleMe))
	mux.HandleFunc("POST /api/orgs", s.auth(s.handleCreateOrg))

	org := func(h http.HandlerFunc) http.HandlerFunc { return s.auth(s.org(h)) }
	mux.HandleFunc("GET /api/org", org(s.handleGetOrg))
	mux.HandleFunc("GET /api/org/members", org(s.handleListMembers))
	mux.HandleFunc("POST /api/org/members", org(s.handleAddMember))
	mux.HandleFunc("PATCH /api/org/members/{id}", org(s.handleUpdateMemberRole))
	mux.HandleFunc("PATCH /api/org/members/{id}/profile", org(s.handleUpdateMemberProfile))
	mux.HandleFunc("DELETE /api/org/members/{id}", org(s.handleRemoveMember))
	mux.HandleFunc("GET /api/org/invites", org(s.handleListInvites))
	mux.HandleFunc("POST /api/org/invites", org(s.handleCreateInvite))
	mux.HandleFunc("DELETE /api/org/invites/{id}", org(s.handleRevokeInvite))
	mux.HandleFunc("POST /api/invites/redeem", s.auth(s.handleRedeemInvite))
	mux.HandleFunc("GET /api/org/directory", org(s.handleOrgDirectory))
	mux.HandleFunc("GET /api/search", org(s.handleGlobalSearch))
	mux.HandleFunc("GET /api/org/departments", org(s.handleListDepartments))
	mux.HandleFunc("POST /api/org/departments", org(s.handleCreateDepartment))
	mux.HandleFunc("PATCH /api/org/departments/{id}", org(s.handleUpdateDepartment))
	mux.HandleFunc("DELETE /api/org/departments/{id}", org(s.handleDeleteDepartment))
	mux.HandleFunc("POST /api/org/departments/{id}/members", org(s.handleAddDeptMember))
	mux.HandleFunc("DELETE /api/org/departments/{id}/members/{uid}", org(s.handleRemoveDeptMember))
	mux.HandleFunc("GET /api/org/online", org(s.handleOnline))

	mux.HandleFunc("GET /api/admin/overview", s.auth(s.handleAdminOverview))
	mux.HandleFunc("GET /api/admin/users", s.auth(s.handleAdminListUsers))
	mux.HandleFunc("GET /api/admin/orgs/{id}/departments", s.auth(s.handleAdminListDepartments))
	mux.HandleFunc("POST /api/admin/orgs/{id}/departments", s.auth(s.handleAdminCreateDepartment))
	mux.HandleFunc("PATCH /api/admin/orgs/{id}/departments/{deptId}", s.auth(s.handleAdminUpdateDepartment))
	mux.HandleFunc("DELETE /api/admin/orgs/{id}/departments/{deptId}", s.auth(s.handleAdminDeleteDepartment))
	mux.HandleFunc("POST /api/admin/orgs/{id}/departments/{deptId}/members", s.auth(s.handleAdminAddDeptMember))
	mux.HandleFunc("DELETE /api/admin/orgs/{id}/departments/{deptId}/members/{uid}", s.auth(s.handleAdminRemoveDeptMember))
	mux.HandleFunc("GET /api/admin/settings/ai", s.auth(s.handleGetAISettings))
	mux.HandleFunc("PUT /api/admin/settings/ai", s.auth(s.handleSaveAISettings))
	mux.HandleFunc("GET /api/admin/asr/models", s.auth(s.handleGetASRModels))
	mux.HandleFunc("POST /api/admin/asr/runtime/download", s.auth(s.handleDownloadASRRuntime))
	mux.HandleFunc("POST /api/admin/asr/models/{id}/download", s.auth(s.handleDownloadASRModel))
	mux.HandleFunc("POST /api/admin/asr/models/{id}/activate", s.auth(s.handleActivateASRModel))
	mux.HandleFunc("DELETE /api/admin/asr/models/{id}", s.auth(s.handleDeleteASRModel))
	mux.HandleFunc("POST /api/admin/orgs/{id}/members", s.auth(s.handleAdminAddMember))
	mux.HandleFunc("PATCH /api/admin/orgs/{id}/members/{uid}", s.auth(s.handleAdminUpdateMemberRole))
	mux.HandleFunc("DELETE /api/admin/orgs/{id}/members/{uid}", s.auth(s.handleAdminRemoveMember))

	mux.HandleFunc("GET /api/conversations", org(s.handleListConversations))
	mux.HandleFunc("POST /api/conversations/direct", org(s.handleDirectConversation))
	mux.HandleFunc("POST /api/conversations/group", org(s.handleGroupConversation))
	mux.HandleFunc("GET /api/conversations/{id}", org(s.handleGetConversation))
	mux.HandleFunc("PATCH /api/conversations/{id}", org(s.handleRenameConversation))
	mux.HandleFunc("PATCH /api/conversations/{id}/settings", org(s.handleUpdateConversationSettings))
	mux.HandleFunc("GET /api/conversations/{id}/messages", org(s.handleListMessages))
	mux.HandleFunc("POST /api/conversations/{id}/messages", org(s.handleSendMessage))
	mux.HandleFunc("POST /api/conversations/{id}/read", org(s.handleMarkRead))
	mux.HandleFunc("POST /api/messages/{id}/reactions", org(s.handleToggleMessageReaction))
	mux.HandleFunc("GET /api/conversations/{id}/search", org(s.handleSearchMessages))
	mux.HandleFunc("POST /api/conversations/{id}/members", org(s.handleAddConversationMembers))
	mux.HandleFunc("POST /api/conversations/{id}/leave", org(s.handleLeaveConversation))

	mux.HandleFunc("POST /api/files", org(s.handleUpload))
	mux.HandleFunc("GET /api/files/{id}", s.auth(s.handleDownload))

	mux.HandleFunc("POST /api/meetings", org(s.handleCreateMeeting))
	mux.HandleFunc("GET /api/meetings/{id}", org(s.handleGetMeeting))
	mux.HandleFunc("POST /api/meetings/{id}/join", org(s.handleJoinMeeting))
	mux.HandleFunc("POST /api/meetings/{id}/leave", org(s.handleLeaveMeeting))
	mux.HandleFunc("POST /api/meetings/{id}/end", org(s.handleEndMeeting))
	mux.HandleFunc("POST /api/meetings/{id}/audio", org(s.handleUploadMeetingAudio))
	mux.HandleFunc("GET /api/meetings/{id}/minutes", org(s.handleGetMeetingMinutes))
	mux.HandleFunc("POST /api/meetings/{id}/summary", org(s.handleGenerateMeetingSummary))
	mux.HandleFunc("POST /api/meetings/{id}/invite", org(s.handleInviteMeetingMembers))
	mux.HandleFunc("GET /api/meetings/{id}/todo-drafts", org(s.handleGetMeetingTodoDrafts))
	mux.HandleFunc("POST /api/meetings/{id}/todo-drafts/extract", org(s.handleExtractMeetingTodoDrafts))
	mux.HandleFunc("PATCH /api/meetings/{id}/todo-drafts/{draftId}", org(s.handleUpdateMeetingTodoDraft))
	mux.HandleFunc("DELETE /api/meetings/{id}/todo-drafts/{draftId}", org(s.handleDeleteMeetingTodoDraft))
	mux.HandleFunc("POST /api/meetings/{id}/todo-drafts/confirm", org(s.handleConfirmMeetingTodoDrafts))
	mux.HandleFunc("GET /api/me/meeting-invites", org(s.handleListMyMeetingInvites))
	mux.HandleFunc("POST /api/meeting-invites/{id}/accept", org(s.handleAcceptMeetingInvite))
	mux.HandleFunc("POST /api/meeting-invites/{id}/reject", org(s.handleRejectMeetingInvite))

	mux.HandleFunc("GET /api/calendar/events", org(s.handleListCalendarEvents))
	mux.HandleFunc("POST /api/calendar/events", org(s.handleCreateCalendarEvent))
	mux.HandleFunc("PATCH /api/calendar/events/{id}", org(s.handleUpdateCalendarEvent))
	mux.HandleFunc("DELETE /api/calendar/events/{id}", org(s.handleDeleteCalendarEvent))
	mux.HandleFunc("GET /api/todos", org(s.handleListTodos))
	mux.HandleFunc("POST /api/todos", org(s.handleCreateTodo))
	mux.HandleFunc("PATCH /api/todos/{id}", org(s.handleUpdateTodo))
	mux.HandleFunc("DELETE /api/todos/{id}", org(s.handleDeleteTodo))

	mux.HandleFunc("GET /api/docs/overview", org(s.handleDocsOverview))
	mux.HandleFunc("GET /api/docs/search", org(s.handleSearchDocs))
	mux.HandleFunc("POST /api/docs/spaces", org(s.handleCreateDocSpace))
	mux.HandleFunc("PATCH /api/docs/spaces/{id}", org(s.handleUpdateDocSpace))
	mux.HandleFunc("DELETE /api/docs/spaces/{id}", org(s.handleDeleteDocSpace))
	mux.HandleFunc("GET /api/docs/spaces/{id}/tree", org(s.handleGetDocSpaceTree))
	mux.HandleFunc("GET /api/docs/spaces/{id}/members", org(s.handleListDocSpaceMembers))
	mux.HandleFunc("POST /api/docs/spaces/{id}/members", org(s.handleAddDocSpaceMember))
	mux.HandleFunc("PATCH /api/docs/spaces/{id}/members/{uid}", org(s.handleUpdateDocSpaceMember))
	mux.HandleFunc("DELETE /api/docs/spaces/{id}/members/{uid}", org(s.handleRemoveDocSpaceMember))
	mux.HandleFunc("POST /api/docs/spaces/{id}/nodes", org(s.handleCreateDocNode))
	mux.HandleFunc("GET /api/docs/nodes/{id}", org(s.handleGetDocNode))
	mux.HandleFunc("PATCH /api/docs/nodes/{id}", org(s.handleUpdateDocNode))
	mux.HandleFunc("DELETE /api/docs/nodes/{id}", org(s.handleDeleteDocNode))
	mux.HandleFunc("PATCH /api/docs/nodes/{id}/move", org(s.handleMoveDocNode))
	mux.HandleFunc("POST /api/docs/nodes/{id}/copy", org(s.handleCopyDocNode))
	mux.HandleFunc("GET /api/docs/nodes/{id}/download", org(s.handleDownloadDocNode))
	mux.HandleFunc("GET /api/docs/nodes/{id}/export", org(s.handleExportDocNode))
	mux.HandleFunc("GET /api/docs/nodes/{id}/permissions", org(s.handleGetDocNodePermissions))
	mux.HandleFunc("PUT /api/docs/nodes/{id}/permissions", org(s.handleSetDocNodePermission))
	mux.HandleFunc("DELETE /api/docs/nodes/{id}/permissions/{uid}", org(s.handleDeleteDocNodePermission))
	mux.HandleFunc("PUT /api/docs/nodes/{id}/org-permissions", org(s.handleSetDocNodeOrgPermission))
	mux.HandleFunc("DELETE /api/docs/nodes/{id}/org-permissions/{deptId}", org(s.handleDeleteDocNodeOrgPermission))
	mux.HandleFunc("GET /api/docs/spaces/{id}/org-permissions", org(s.handleListDocSpaceOrgPermissions))
	mux.HandleFunc("PUT /api/docs/spaces/{id}/org-permissions", org(s.handleSetDocSpaceOrgPermission))
	mux.HandleFunc("DELETE /api/docs/spaces/{id}/org-permissions/{deptId}", org(s.handleDeleteDocSpaceOrgPermission))

	if s.WebDir != "" {
		if st, err := os.Stat(s.WebDir); err == nil && st.IsDir() {
			mux.Handle("GET /", spaHandler(s.WebDir))
		}
	}
	return mux
}

func (s *Server) handleClientConfig(w http.ResponseWriter, r *http.Request) {
	ice := []map[string]any{{"urls": []string{"stun:stun.l.google.com:19302"}}}
	if raw := os.Getenv("ETONE_ICE_SERVERS"); raw != "" {
		var parsed []map[string]any
		if err := json.Unmarshal([]byte(raw), &parsed); err == nil {
			ice = parsed
		}
	}
	aiCfg := ai.Load(r.Context(), s.DB, s.DataDir)
	chunkSeconds, uploadConcurrency := 5, 2
	if aiCfg.ASRProvider == "sensevoice" {
		// The client uses VAD endpointing (one request per spoken utterance,
		// flushed after ~0.8s silence); chunk_seconds is the max utterance
		// length before a forced split. The persistent worker reuses the
		// loaded model so each utterance transcribes in well under a second.
		chunkSeconds, uploadConcurrency = 12, 4
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ice_servers":   ice,
		"max_upload_mb": s.MaxUpload >> 20,
		"meeting_ai": map[string]any{
			"asr_ready":          aiCfg.ASRReady(),
			"llm_ready":          aiCfg.LLMReady(),
			"chunk_seconds":      chunkSeconds,
			"upload_concurrency": uploadConcurrency,
		},
	})
}

func (s *Server) auth(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		token := ""
		if h := r.Header.Get("Authorization"); strings.HasPrefix(h, "Bearer ") {
			token = strings.TrimSpace(strings.TrimPrefix(h, "Bearer "))
		}
		if token == "" {
			token = r.URL.Query().Get("token")
		}
		if token == "" {
			writeErr(w, http.StatusUnauthorized, "未登录")
			return
		}
		uid, err := parseToken(token, s.Secret)
		if err != nil {
			writeErr(w, http.StatusUnauthorized, "登录已失效，请重新登录")
			return
		}
		u, err := s.loadUser(r.Context(), uid)
		if err != nil {
			writeErr(w, http.StatusUnauthorized, "用户不存在")
			return
		}
		next(w, r.WithContext(context.WithValue(r.Context(), ctxKeyUser, u)))
	}
}

func (s *Server) org(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		u := currentUser(r)
		orgID := r.Header.Get("X-Org-Id")
		if orgID == "" {
			orgID = r.URL.Query().Get("org")
		}
		if !validUUID(orgID) {
			writeErr(w, http.StatusBadRequest, "缺少组织上下文")
			return
		}
		var o OrgInfo
		o.ID = orgID
		err := s.DB.QueryRow(r.Context(), `
			SELECT o.name, o.is_personal, om.role
			FROM org_members om JOIN orgs o ON o.id = om.org_id
			WHERE om.org_id = $1 AND om.user_id = $2`, orgID, u.ID).
			Scan(&o.Name, &o.IsPersonal, &o.Role)
		if errors.Is(err, pgx.ErrNoRows) {
			writeErr(w, http.StatusForbidden, "你不是该组织成员")
			return
		}
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "查询组织失败")
			return
		}
		next(w, r.WithContext(context.WithValue(r.Context(), ctxKeyOrg, &o)))
	}
}

func (s *Server) requireAdmin(w http.ResponseWriter, r *http.Request) bool {
	o := currentOrg(r)
	if o.Role != "owner" && o.Role != "admin" {
		writeErr(w, http.StatusForbidden, "需要管理员权限")
		return false
	}
	return true
}

func (s *Server) loadUser(ctx context.Context, id string) (*UserInfo, error) {
	var u UserInfo
	var statusEmoji, statusText string
	var statusExpires *time.Time
	err := s.DB.QueryRow(ctx, `
		SELECT u.id, u.username, u.display_name, u.avatar_color, u.is_platform_admin, u.is_super_admin,
		       COALESCE(us.emoji, ''), COALESCE(us.text, ''), se.expires_at
		FROM users u
		LEFT JOIN user_statuses us ON us.user_id = u.id
		LEFT JOIN user_status_expirations se ON se.user_id = us.user_id
		WHERE u.id = $1`, id).
		Scan(&u.ID, &u.Username, &u.DisplayName, &u.AvatarColor, &u.IsPlatformAdmin, &u.IsSuperAdmin, &statusEmoji, &statusText, &statusExpires)
	if err != nil {
		return nil, err
	}
	u.Status = activeUserStatus(statusEmoji, statusText, statusExpires)
	return &u, nil
}

func (s *Server) requirePlatformAdmin(w http.ResponseWriter, r *http.Request) bool {
	u := currentUser(r)
	if u == nil || !u.IsPlatformAdmin {
		writeErr(w, http.StatusForbidden, "需要平台管理员权限")
		return false
	}
	return true
}

func spaHandler(dir string) http.Handler {
	abs, _ := filepath.Abs(dir)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		clean := filepath.Clean("/" + r.URL.Path)
		p := filepath.Join(abs, filepath.FromSlash(clean))
		if rel, err := filepath.Rel(abs, p); err != nil || strings.HasPrefix(rel, "..") {
			http.NotFound(w, r)
			return
		}
		if st, err := os.Stat(p); err == nil && !st.IsDir() {
			http.ServeFile(w, r, p)
			return
		}
		http.ServeFile(w, r, filepath.Join(abs, "index.html"))
	})
}
