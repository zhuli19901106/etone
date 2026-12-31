package api

import (
	"context"
	"log"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"etone/server/internal/realtime"
)

func statusSweepInterval() time.Duration {
	if v := strings.TrimSpace(os.Getenv("ETONE_STATUS_SWEEP_SECONDS")); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			return time.Duration(n) * time.Second
		}
	}
	// Personal statuses last minutes to days; a 5-minute sweep keeps database
	// load negligible. Startup still performs one immediate sweep.
	return 5 * time.Minute
}

// startStatusSweeper runs the server-side status clock. It clears expired
// statuses in the database and notifies subscribers that the status ended.
// The partial index users_status_expires_idx keeps the sweep cheap even with
// tens of thousands of users and only a small number of active expiring
// statuses.
func (s *Server) startStatusSweeper() {
	go func() {
		ctx := context.Background()
		s.sweepExpiredStatuses(ctx)
		ticker := time.NewTicker(statusSweepInterval())
		defer ticker.Stop()
		for range ticker.C {
			s.sweepExpiredStatuses(ctx)
		}
	}()
}

func (s *Server) sweepExpiredStatuses(ctx context.Context) {
	// Scan only the tiny expiration queue (only timed statuses have a row),
	// then delete the matching status details by primary key.
	rows, err := s.DB.Query(ctx, `
		WITH expired AS (
			DELETE FROM user_status_expirations
			WHERE expires_at <= now()
			RETURNING user_id
		)
		DELETE FROM user_statuses
		WHERE user_id IN (SELECT user_id FROM expired)
		RETURNING user_id`)
	if err != nil {
		log.Printf("status sweep failed: %v", err)
		return
	}
	ids := []string{}
	for rows.Next() {
		var id string
		if rows.Scan(&id) == nil {
			ids = append(ids, id)
		}
	}
	rows.Close()
	for _, id := range ids {
		s.broadcastUserStatus(id, nil)
	}
}

func (s *Server) broadcastUserStatus(userID string, status *UserStatus) {
	s.Hub.BroadcastStatus(userID, realtime.Event{
		Type: "user.status",
		Data: map[string]any{"user_id": userID, "status": status},
	})
}

func (s *Server) updateStatusSubscriptions(orgID, userID string, targets []string) {
	valid := []string{}
	seen := map[string]bool{}
	candidates := []string{}
	for _, id := range targets {
		id = strings.TrimSpace(id)
		if !validUUID(id) || seen[id] {
			continue
		}
		seen[id] = true
		if id == userID {
			continue
		}
		candidates = append(candidates, id)
		if len(candidates) > 200 {
			break
		}
	}
	if len(candidates) > 0 {
		rows, err := s.DB.Query(context.Background(), `
			SELECT user_id FROM org_members
			WHERE org_id = $1 AND user_id = ANY(string_to_array($2, ',')::uuid[])`,
			orgID, strings.Join(candidates, ","))
		if err == nil {
			for rows.Next() {
				var id string
				if rows.Scan(&id) == nil {
					valid = append(valid, id)
				}
			}
			rows.Close()
		}
	}
	s.Hub.SetStatusSubscriptions(orgID, userID, valid)
	// Push the current status of the subscriber's own user and each newly
	// watched user so a freshly opened chat/profile does not rely on stale
	// data cached from app startup.
	ids := append([]string{userID}, valid...)
	snapshots := map[string]*UserStatus{}
	if rows, err := s.DB.Query(context.Background(), `
		SELECT us.user_id, us.emoji, us.text, se.expires_at
		FROM user_statuses us
		LEFT JOIN user_status_expirations se ON se.user_id = us.user_id
		WHERE us.user_id = ANY(string_to_array($1, ',')::uuid[])`, strings.Join(ids, ",")); err == nil {
		for rows.Next() {
			var id, emoji, text string
			var expires *time.Time
			if rows.Scan(&id, &emoji, &text, &expires) == nil {
				snapshots[id] = activeUserStatus(emoji, text, expires)
			}
		}
		rows.Close()
	}
	for _, id := range ids {
		s.Hub.SendToUser(orgID, userID, realtime.Event{
			Type: "user.status",
			Data: map[string]any{"user_id": id, "status": snapshots[id]},
		})
	}
}

// PUT /api/me/status — any user may set/clear their own status with an
// optional auto-expire time. Users can never modify another user's status.
func (s *Server) handleUpdateMyStatus(w http.ResponseWriter, r *http.Request) {
	u := currentUser(r)
	var req struct {
		Emoji     string  `json:"emoji"`
		Text      string  `json:"text"`
		ExpiresAt *string `json:"expires_at"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	emoji := strings.TrimSpace(req.Emoji)
	text := strings.TrimSpace(req.Text)
	if utf8.RuneCountInString(emoji) > 16 {
		writeErr(w, http.StatusBadRequest, "状态图标过长")
		return
	}
	if utf8.RuneCountInString(text) > 40 {
		writeErr(w, http.StatusBadRequest, "状态名称最长 40 个字")
		return
	}
	var expiresAt *time.Time
	if text == "" {
		emoji = ""
	} else if req.ExpiresAt != nil && strings.TrimSpace(*req.ExpiresAt) != "" {
		t, err := time.Parse(time.RFC3339, strings.TrimSpace(*req.ExpiresAt))
		if err != nil {
			writeErr(w, http.StatusBadRequest, "自动过期时间格式错误")
			return
		}
		if !t.After(time.Now()) {
			writeErr(w, http.StatusBadRequest, "自动过期时间必须晚于当前时间")
			return
		}
		expiresAt = &t
	}
	ctx := r.Context()
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "保存状态失败")
		return
	}
	defer tx.Rollback(ctx)
	if text == "" {
		if _, err := tx.Exec(ctx, `DELETE FROM user_statuses WHERE user_id = $1`, u.ID); err != nil {
			writeErr(w, http.StatusInternalServerError, "清除状态失败")
			return
		}
	} else {
		if _, err := tx.Exec(ctx, `
			INSERT INTO user_statuses(user_id, emoji, text)
			VALUES($1, $2, $3)
			ON CONFLICT (user_id) DO UPDATE
			SET emoji = EXCLUDED.emoji, text = EXCLUDED.text`,
			u.ID, emoji, text); err != nil {
			writeErr(w, http.StatusInternalServerError, "保存状态失败")
			return
		}
		if expiresAt != nil {
			if _, err := tx.Exec(ctx, `
				INSERT INTO user_status_expirations(user_id, expires_at)
				VALUES($1, $2)
				ON CONFLICT (user_id) DO UPDATE SET expires_at = EXCLUDED.expires_at`,
				u.ID, expiresAt); err != nil {
				writeErr(w, http.StatusInternalServerError, "保存状态失败")
				return
			}
		} else {
			if _, err := tx.Exec(ctx, `DELETE FROM user_status_expirations WHERE user_id = $1`, u.ID); err != nil {
				writeErr(w, http.StatusInternalServerError, "保存状态失败")
				return
			}
		}
	}
	if err := tx.Commit(ctx); err != nil {
		writeErr(w, http.StatusInternalServerError, "保存状态失败")
		return
	}
	updated, err := s.loadUser(ctx, u.ID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询用户失败")
		return
	}
	s.broadcastUserStatus(updated.ID, updated.Status)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "user": updated, "status": updated.Status})
}
