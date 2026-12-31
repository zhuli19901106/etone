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

func TestSummarizeRebuildPromptUsesFullTranscriptAndExistingSummary(t *testing.T) {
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
		_, _ = w.Write([]byte(`{"choices":[{"finish_reason":"stop","message":{"content":"## 会议摘要\n整理完成"}}]}`))
	}))
	defer srv.Close()
	cfg := Config{LLMEnabled: true, LLMBaseURL: srv.URL, LLMModel: "test-model"}
	got, err := cfg.SummarizeRebuild(context.Background(),
		"## 会议摘要\n@super admin 指派 @刘洋 后天升级系统",
		"[02:54:57] super admin：刘洋你后天去客户那边升级系统\n[02:55:16] 刘洋：研发、测试和发版是不是要推进一下？",
		SummaryContext{MeetingTitle: "语音通话", Participants: []string{"super admin", "刘洋"}},
	)
	if err != nil || !strings.Contains(got, "整理完成") {
		t.Fatalf("SummarizeRebuild failed: got=%q err=%v", got, err)
	}
	if payload.MaxTokens < 32768 {
		t.Fatalf("max_tokens too small for reasoning model: %d", payload.MaxTokens)
	}
	if len(payload.Messages) != 2 {
		t.Fatalf("expected system+user messages, got %d", len(payload.Messages))
	}
	system, user := payload.Messages[0].Content, payload.Messages[1].Content
	for _, want := range []string{"完整整理", "不得合并省略", "不同事项", "@姓名", "谁向谁提出", "已有纪要中正确"} {
		if !strings.Contains(system, want) {
			t.Fatalf("system prompt missing %q: %s", want, system)
		}
	}
	for _, want := range []string{"super admin", "刘洋", "指派 @刘洋 后天升级系统", "研发、测试和发版是不是要推进一下", "完整发言记录"} {
		if !strings.Contains(user, want) {
			t.Fatalf("user prompt missing %q: %s", want, user)
		}
	}
}

func TestChatCompletionRetriesWhenReasoningExhaustsBudget(t *testing.T) {
	var budgets []int
	calls := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		var payload struct {
			MaxTokens int `json:"max_tokens"`
		}
		_ = json.Unmarshal(raw, &payload)
		budgets = append(budgets, payload.MaxTokens)
		calls++
		w.Header().Set("Content-Type", "application/json")
		if calls == 1 {
			_, _ = w.Write([]byte(`{"choices":[{"finish_reason":"length","message":{"content":"","reasoning_content":"thinking used all tokens"}}]}`))
			return
		}
		_, _ = w.Write([]byte(`{"choices":[{"finish_reason":"stop","message":{"content":"## 会议摘要\n完整结果"}}]}`))
	}))
	defer srv.Close()
	cfg := Config{LLMEnabled: true, LLMBaseURL: srv.URL, LLMModel: "test-model"}
	got, err := cfg.SummarizeUpdate(context.Background(), "", "super admin：安排工作", false, SummaryContext{})
	if err != nil {
		t.Fatalf("expected retry to succeed, got %v", err)
	}
	if !strings.Contains(got, "完整结果") {
		t.Fatalf("unexpected content %q", got)
	}
	if calls != 2 || len(budgets) != 2 || budgets[1] != budgets[0]*2 {
		t.Fatalf("expected one retry with doubled budget, calls=%d budgets=%v", calls, budgets)
	}
}

func TestChatCompletionRejectsTruncatedOutput(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"finish_reason":"length","message":{"content":"## 会议摘要\n并指派 @刘洋"}}]}`))
	}))
	defer srv.Close()
	cfg := Config{LLMEnabled: true, LLMBaseURL: srv.URL, LLMModel: "test-model"}
	_, err := cfg.SummarizeUpdate(context.Background(), "", "super admin：安排工作", false, SummaryContext{})
	if err == nil || !strings.Contains(err.Error(), "截断") {
		t.Fatalf("expected truncation error, got %v", err)
	}
}
