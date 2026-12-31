package ai

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestExtractMeetingTodosParsesStrictJSON(t *testing.T) {
	var payload struct {
		MaxTokens int `json:"max_tokens"`
		Messages  []struct {
			Role    string `json:"role"`
			Content string `json:"content"`
		} `json:"messages"`
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(raw, &payload)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"finish_reason":"stop","message":{"content":"{\"todos\":[{\"title\":\"升级系统\",\"description\":\"去客户现场\",\"location\":\"客户现场\",\"assignee_name\":\"刘洋\",\"due_text\":\"后天\",\"time_start\":\"\",\"time_end\":\"\",\"source_quote\":\"@super admin 指派 @刘洋 后天赴客户更新系统\"},{\"title\":\"推进研发\",\"description\":\"\",\"location\":\"\",\"assignee_name\":\"super admin\",\"due_text\":\"待确认\",\"time_start\":\"10:30\",\"time_end\":\"11:00\",\"source_quote\":\"@刘洋 请 @super admin 推进平台研发\"}]}"}}]}`))
	}))
	defer srv.Close()
	cfg := Config{LLMEnabled: true, LLMBaseURL: srv.URL, LLMModel: "test-model"}
	summary := "## 待办事项\n- [ ] 升级系统（负责人：@刘洋，截止：后天）\n- [ ] 推进研发（负责人：@super admin）"
	items, err := cfg.ExtractMeetingTodos(context.Background(), summary, SummaryContext{
		MeetingTitle: "语音通话",
		Participants: []string{"super admin", "刘洋"},
	}, "2026-12-31 15:00 周四")
	if err != nil {
		t.Fatalf("ExtractMeetingTodos failed: %v", err)
	}
	if len(items) != 2 || items[0].Assignee != "刘洋" || items[1].TimeStart != "10:30" {
		t.Fatalf("unexpected items: %+v", items)
	}
	if payload.MaxTokens < 8192 {
		t.Fatalf("max_tokens too small for extraction: %d", payload.MaxTokens)
	}
	if len(payload.Messages) != 2 {
		t.Fatalf("expected system+user messages, got %d", len(payload.Messages))
	}
	system, user := payload.Messages[0].Content, payload.Messages[1].Content
	for _, want := range []string{"严格 JSON", "只抽取，不推测", "source_quote", "due_text", "参会人员"} {
		if !strings.Contains(system, want) {
			t.Fatalf("system prompt missing %q", want)
		}
	}
	for _, want := range []string{"super admin", "刘洋", "2026-12-31 15:00 周四", "升级系统", "最终会议纪要"} {
		if !strings.Contains(user, want) {
			t.Fatalf("user prompt missing %q: %s", want, user)
		}
	}
}
