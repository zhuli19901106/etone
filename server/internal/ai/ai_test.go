package ai

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestNormalizeASRModel(t *testing.T) {
	if got := NormalizeASRModel("qwen", "Qwen3-ASR-1.7B"); got != "Qwen/Qwen3-ASR-1.7B" {
		t.Fatalf("expected normalized model id, got %q", got)
	}
	if got := NormalizeASRModel("qwen", "Qwen/Qwen3-ASR-1.7B"); got != "Qwen/Qwen3-ASR-1.7B" {
		t.Fatalf("full model id should stay unchanged, got %q", got)
	}
	if got := NormalizeASRModel("http", "Qwen3-ASR-1.7B"); got != "Qwen3-ASR-1.7B" {
		t.Fatalf("other providers should not be rewritten, got %q", got)
	}
}

func TestTranscribeQwenErrorMapping(t *testing.T) {
	wavPath := filepath.Join(t.TempDir(), "a.wav")
	if err := os.WriteFile(wavPath, []byte("RIFF"), 0o600); err != nil {
		t.Fatal(err)
	}
	cases := []struct {
		name     string
		status   int
		body     string
		contains string
	}{
		{"model missing", 400, `{"code":20012,"message":"Model does not exist. Please check it carefully."}`, "模型不存在"},
		{"bad key", 401, `{"message":"Invalid token"}`, "API Key 无效"},
		{"rate limited", 429, `{"message":"Too many requests"}`, "频率或额度受限"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(tc.status)
				_, _ = w.Write([]byte(tc.body))
			}))
			defer srv.Close()
			cfg := Config{ASRProvider: "qwen", ASRBaseURL: srv.URL, ASRModel: "Qwen/Qwen3-ASR-1.7B", ASRAPIKey: "sk-test"}
			_, err := cfg.Transcribe(context.Background(), wavPath, "audio/wav")
			if err == nil || !strings.Contains(err.Error(), tc.contains) {
				t.Fatalf("expected error containing %q, got %v", tc.contains, err)
			}
		})
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"text":" 你好，世界 "}`))
	}))
	defer srv.Close()
	cfg := Config{ASRProvider: "qwen", ASRBaseURL: srv.URL, ASRModel: "Qwen/Qwen3-ASR-1.7B"}
	text, err := cfg.Transcribe(context.Background(), wavPath, "audio/wav")
	if err != nil || text != "你好，世界" {
		t.Fatalf("unexpected transcribe result: text=%q err=%v", text, err)
	}
}

func TestTranscriptionEndpointNormalization(t *testing.T) {
	cases := map[string]string{
		"https://api.example.com/v1":                      "https://api.example.com/v1/audio/transcriptions",
		"https://api.example.com/v1/":                     "https://api.example.com/v1/audio/transcriptions",
		"https://api.example.com":                         "https://api.example.com/v1/audio/transcriptions",
		"https://api.example.com/v1/audio/transcriptions": "https://api.example.com/v1/audio/transcriptions",
		"http://127.0.0.1:9000/inference":                 "http://127.0.0.1:9000/inference",
	}
	for in, want := range cases {
		if got := TranscriptionEndpoint(in); got != want {
			t.Fatalf("TranscriptionEndpoint(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestTranscribeQwenOmitsLanguageAndParsesVariants(t *testing.T) {
	wavPath := filepath.Join(t.TempDir(), "a.wav")
	if err := os.WriteFile(wavPath, []byte("RIFF"), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, body := range []string{
		`{"text":"普通结果"}`,
		`{"result":{"text":"result 结果"}}`,
		`{"segments":[{"text":"分段"},{"text":"结果"}]}`,
		`"plain 结果"`,
	} {
		var gotBody string
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			raw, _ := io.ReadAll(r.Body)
			gotBody = string(raw)
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(body))
		}))
		cfg := Config{ASRProvider: "qwen", ASRBaseURL: srv.URL + "/v1", ASRModel: "Qwen/Qwen3-ASR-1.7B", ASRLanguage: "zh"}
		if _, err := cfg.Transcribe(context.Background(), wavPath, "audio/wav"); err != nil {
			srv.Close()
			t.Fatalf("body %s failed: %v", body, err)
		}
		srv.Close()
		if strings.Contains(gotBody, `name="language"`) || strings.Contains(gotBody, `name="response_format"`) {
			t.Fatalf("Qwen request must only send file + model, got multipart body with extra fields")
		}
		if !strings.Contains(gotBody, `name="model"`) || !strings.Contains(gotBody, `name="file"`) {
			t.Fatalf("Qwen request missing file/model fields")
		}
	}
}

func TestSenseVoiceLanguage(t *testing.T) {
	if got := senseVoiceLanguage("zh-CN"); got != "zh" {
		t.Fatalf("zh-CN -> %q", got)
	}
	if got := senseVoiceLanguage(""); got != "auto" {
		t.Fatalf("empty -> %q", got)
	}
	if got := senseVoiceLanguage("yue"); got != "yue" {
		t.Fatalf("yue -> %q", got)
	}
}

func TestParseSenseVoiceOutput(t *testing.T) {
	out := "Creating recognizer ...\nrecognizer created in 3.320 s\nStarted\nDone!\n" +
		`{"lang": "<|zh|>", "emotion": "<|NEUTRAL|>", "event": "<|Speech|>", "text": "<|zh|><|NEUTRAL|><|Speech|><|woitn|>大家好，今天讨论项目。", "timestamps": [0.1]}`
	got := parseSenseVoiceOutput(out)
	if got != "大家好，今天讨论项目。" {
		t.Fatalf("unexpected sensevoice text: %q", got)
	}
}

func TestSummarizeUpdatePromptUsesParticipantContext(t *testing.T) {
	var gotBody string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		gotBody = string(raw)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"## 会议摘要\n测试"}}]}`))
	}))
	defer srv.Close()
	cfg := Config{LLMEnabled: true, LLMBaseURL: srv.URL, LLMModel: "test-model"}
	_, err := cfg.SummarizeUpdate(context.Background(), "", "super admin：让刘阳后天去客户那升级系统。刘阳：我们系统得先发一版。", false, SummaryContext{
		MeetingTitle: "语音通话",
		Participants: []string{"super admin", "刘洋"},
	})
	if err != nil {
		t.Fatalf("SummarizeUpdate failed: %v", err)
	}
	for _, want := range []string{"super admin", "刘洋", "同音", "指派", "方向", "会议主题", "刘阳", "@姓名"} {
		if !strings.Contains(gotBody, want) {
			t.Fatalf("summary request missing %q: %s", want, gotBody)
		}
	}
}
