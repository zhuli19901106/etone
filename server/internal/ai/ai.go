package ai

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"mime/multipart"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

// Config holds global AI settings (ASR + LLM). It is persisted as JSON in
// app_settings(key='ai') and seeded from environment variables on first use.
type Config struct {
	LLMEnabled bool   `json:"llm_enabled"`
	LLMBaseURL string `json:"llm_base_url"`
	LLMAPIKey  string `json:"llm_api_key"`
	LLMModel   string `json:"llm_model"`

	ASRProvider      string `json:"asr_provider"` // sensevoice | qwen | disabled (http/command kept for legacy)
	ASRBaseURL       string `json:"asr_base_url"`
	ASRAPIKey        string `json:"asr_api_key"`
	ASRModel         string `json:"asr_model"`
	ASRLanguage      string `json:"asr_language"`
	WhisperBinary    string `json:"whisper_binary,omitempty"`
	WhisperModelPath string `json:"whisper_model_path,omitempty"`

	// Locally detected sherpa-onnx SenseVoice runtime/model paths.
	SenseVoiceBinary string `json:"sensevoice_binary,omitempty"`
	SenseVoiceModel  string `json:"sensevoice_model,omitempty"`
	SenseVoiceTokens string `json:"sensevoice_tokens,omitempty"`
	// Optional persistent worker binary (reuses the loaded model across chunks).
	SenseVoiceWorker string `json:"-"`
}

// NormalizeASRModel repairs common model-id shorthand for the Qwen ASR API.
func NormalizeASRModel(provider, model string) string {
	return normalizeASRModel(provider, model)
}

// normalizeASRModel repairs common model-id shorthand for the Qwen ASR API
// (e.g. "Qwen3-ASR-1.7B" -> "Qwen/Qwen3-ASR-1.7B").
func normalizeASRModel(provider, model string) string {
	m := strings.TrimSpace(model)
	if provider == "qwen" && m != "" && !strings.Contains(m, "/") && strings.HasPrefix(strings.ToLower(m), "qwen3-asr") {
		return "Qwen/" + m
	}
	return m
}

func env(key, def string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return def
}

func fromEnv() Config {
	base := strings.TrimSpace(os.Getenv("ETONE_LLM_BASE_URL"))
	model := strings.TrimSpace(os.Getenv("ETONE_LLM_MODEL"))
	enabled := base != "" && model != ""
	if v := strings.ToLower(strings.TrimSpace(os.Getenv("ETONE_LLM_ENABLED"))); v == "0" || v == "false" {
		enabled = false
	}
	if v := strings.ToLower(strings.TrimSpace(os.Getenv("ETONE_LLM_ENABLED"))); v == "1" || v == "true" {
		enabled = true
	}
	provider := strings.ToLower(env("ETONE_ASR_PROVIDER", "disabled"))
	if provider == "builtin" || provider == "command" {
		provider = "sensevoice"
	}
	defaultLang := "zh"
	if provider == "http" || provider == "qwen" {
		defaultLang = ""
	}
	return Config{
		LLMEnabled:       enabled,
		LLMBaseURL:       base,
		LLMAPIKey:        strings.TrimSpace(os.Getenv("ETONE_LLM_API_KEY")),
		LLMModel:         model,
		ASRProvider:      provider,
		ASRBaseURL:       strings.TrimSpace(os.Getenv("ETONE_ASR_BASE_URL")),
		ASRAPIKey:        strings.TrimSpace(os.Getenv("ETONE_ASR_API_KEY")),
		ASRModel:         env("ETONE_ASR_MODEL", "whisper-1"),
		ASRLanguage:      env("ETONE_ASR_LANGUAGE", defaultLang),
		WhisperBinary:    strings.TrimSpace(os.Getenv("ETONE_WHISPER_BIN")),
		WhisperModelPath: strings.TrimSpace(os.Getenv("ETONE_WHISPER_MODEL")),
	}
}

func Load(ctx context.Context, pool *pgxpool.Pool, dataDir ...string) Config {
	cfg := fromEnv()
	var raw []byte
	if err := pool.QueryRow(ctx, `SELECT value FROM app_settings WHERE key = 'ai'`).Scan(&raw); err == nil && len(raw) > 0 {
		_ = json.Unmarshal(raw, &cfg)
	}
	if cfg.ASRProvider == "builtin" || cfg.ASRProvider == "command" {
		cfg.ASRProvider = "sensevoice"
	}
	if cfg.ASRProvider == "" {
		cfg.ASRProvider = "disabled"
	}
	if cfg.ASRProvider == "qwen" {
		cfg.ASRLanguage = ""
	} else if cfg.ASRLanguage == "" && cfg.ASRProvider != "http" {
		cfg.ASRLanguage = "zh"
	}
	cfg.ASRModel = normalizeASRModel(cfg.ASRProvider, cfg.ASRModel)
	dir := env("ETONE_DATA_DIR", "./data")
	if len(dataDir) > 0 && strings.TrimSpace(dataDir[0]) != "" {
		dir = dataDir[0]
	}
	if cfg.ASRProvider == "sensevoice" {
		if bin, model, tokens, ok := builtinSenseVoice(dir); ok {
			cfg.SenseVoiceBinary = bin
			cfg.SenseVoiceModel = model
			cfg.SenseVoiceTokens = tokens
			cfg.SenseVoiceWorker = findSenseVoiceWorker(bin)
		}
	}
	return cfg
}

// builtinSenseVoice looks for the locally installed sherpa-onnx runtime and
// SenseVoice Small model under <dataDir>/models/sensevoice.
func builtinSenseVoice(dataDir string) (string, string, string, bool) {
	base := strings.TrimSpace(os.Getenv("ETONE_SENSEVOICE_DIR"))
	if base == "" {
		base = filepath.Join(dataDir, "models", "sensevoice")
	}
	exe := "sherpa-onnx-offline"
	if runtime.GOOS == "windows" {
		exe = "sherpa-onnx-offline.exe"
	}
	findExe := func(cand string) string {
		if st, err := os.Stat(cand); err == nil && !st.IsDir() && st.Size() > 0 {
			if abs, err := filepath.Abs(cand); err == nil {
				return abs
			}
			return cand
		}
		return ""
	}
	binary := findExe(filepath.Join(base, "runtime", exe))
	if binary == "" {
		binary = findExe(filepath.Join(base, exe))
	}
	if binary == "" {
		return "", "", "", false
	}
	if runtime.GOOS == "windows" {
		dir := filepath.Dir(binary)
		for _, dll := range []string{"onnxruntime.dll", "sherpa-onnx-c-api.dll"} {
			if st, err := os.Stat(filepath.Join(dir, dll)); err != nil || st.IsDir() || st.Size() == 0 {
				return "", "", "", false
			}
		}
	} else if runtime.GOOS == "linux" {
		dir := filepath.Dir(binary)
		for _, so := range []string{"libonnxruntime.so", "libsherpa-onnx-c-api.so"} {
			if st, err := os.Stat(filepath.Join(dir, so)); err != nil || st.IsDir() || st.Size() == 0 {
				return "", "", "", false
			}
		}
	}
	findModel := func(cand string) string {
		if st, err := os.Stat(cand); err == nil && !st.IsDir() && st.Size() > 0 {
			if abs, err := filepath.Abs(cand); err == nil {
				return abs
			}
			return cand
		}
		return ""
	}
	model := findModel(filepath.Join(base, "model.int8.onnx"))
	if model == "" {
		model = findModel(filepath.Join(base, "model.onnx"))
	}
	tokens := findModel(filepath.Join(base, "tokens.txt"))
	if model == "" || tokens == "" {
		return "", "", "", false
	}
	return binary, model, tokens, true
}

func Save(ctx context.Context, pool *pgxpool.Pool, cfg Config) error {
	raw, err := json.Marshal(cfg)
	if err != nil {
		return err
	}
	_, err = pool.Exec(ctx, `
		INSERT INTO app_settings(key, value, updated_at) VALUES('ai', $1, now())
		ON CONFLICT (key) DO UPDATE SET value = $1, updated_at = now()`, raw)
	return err
}

func (c Config) ASRReady() bool {
	switch c.ASRProvider {
	case "http":
		return strings.TrimSpace(c.ASRBaseURL) != ""
	case "qwen":
		return strings.TrimSpace(c.ASRBaseURL) != "" && strings.TrimSpace(c.ASRModel) != ""
	case "sensevoice":
		return strings.TrimSpace(c.SenseVoiceBinary) != "" && strings.TrimSpace(c.SenseVoiceModel) != "" && strings.TrimSpace(c.SenseVoiceTokens) != ""
	case "command":
		return strings.TrimSpace(c.WhisperBinary) != "" && strings.TrimSpace(c.WhisperModelPath) != ""
	default:
		return false
	}
}

func (c Config) LLMReady() bool {
	return c.LLMEnabled && strings.TrimSpace(c.LLMBaseURL) != "" && strings.TrimSpace(c.LLMModel) != ""
}

func audioExtForMime(mime string) string {
	switch {
	case strings.Contains(mime, "mp4"):
		return ".mp4"
	case strings.Contains(mime, "mpeg"), strings.Contains(mime, "mp3"):
		return ".mp3"
	case strings.Contains(mime, "wav"):
		return ".wav"
	case strings.Contains(mime, "ogg"):
		return ".ogg"
	default:
		return ".webm"
	}
}

// TranscriptionEndpoint normalizes a configured Base URL / full endpoint into
// the POST URL for audio transcription. Mirrors the input methods used by
// other clients: accepts base with /v1, bare host, full /audio/transcriptions
// URL, or legacy /inference endpoint.
func TranscriptionEndpoint(base string) string {
	e := strings.TrimRight(strings.TrimSpace(base), "/")
	if e == "" {
		return ""
	}
	lower := strings.ToLower(e)
	if strings.Contains(lower, "/audio/transcriptions") || strings.HasSuffix(lower, "/inference") {
		return e
	}
	if strings.HasSuffix(lower, "/v1") {
		return e + "/audio/transcriptions"
	}
	return e + "/v1/audio/transcriptions"
}

func senseVoiceLanguage(lang string) string {
	v := strings.ToLower(strings.TrimSpace(lang))
	if idx := strings.IndexAny(v, "-_"); idx >= 0 {
		v = v[:idx]
	}
	switch v {
	case "zh", "en", "yue", "ja", "ko":
		return v
	default:
		return "auto"
	}
}

func parseTranscriptionBody(body []byte) (string, error) {
	raw := strings.TrimSpace(string(body))
	if raw == "" {
		return "", nil
	}
	if strings.HasPrefix(raw, "{") || strings.HasPrefix(raw, "[") {
		var obj struct {
			Text   string `json:"text"`
			Result struct {
				Text string `json:"text"`
			} `json:"result"`
			Segments []struct {
				Text string `json:"text"`
			} `json:"segments"`
		}
		if err := json.Unmarshal(body, &obj); err != nil {
			return "", fmt.Errorf("解析语音识别结果失败: %w", err)
		}
		if s := strings.TrimSpace(obj.Text); s != "" {
			return s, nil
		}
		if s := strings.TrimSpace(obj.Result.Text); s != "" {
			return s, nil
		}
		if len(obj.Segments) > 0 {
			var sb strings.Builder
			for _, seg := range obj.Segments {
				sb.WriteString(seg.Text)
			}
			if s := strings.TrimSpace(sb.String()); s != "" {
				return s, nil
			}
		}
		return "", nil
	}
	// Some whisper.cpp / custom gateways return plain text instead of JSON.
	return strings.Trim(raw, "\" \r\n\t"), nil
}

// Transcribe converts a recorded audio file into text using the configured ASR
// provider: local SenseVoice, an OpenAI-compatible /audio/transcriptions HTTP
// endpoint, or a legacy local whisper.cpp command.
func (c Config) Transcribe(ctx context.Context, audioPath, contentType string) (string, error) {
	if !c.ASRReady() {
		return "", errors.New("未配置语音识别（ASR）")
	}
	switch c.ASRProvider {
	case "http", "qwen":
		ext := audioExtForMime(contentType)
		var body bytes.Buffer
		writer := multipart.NewWriter(&body)
		part, err := writer.CreateFormFile("file", "audio"+ext)
		if err != nil {
			return "", err
		}
		f, err := os.Open(audioPath)
		if err != nil {
			return "", err
		}
		defer f.Close()
		if _, err := io.Copy(part, f); err != nil {
			return "", err
		}
		if strings.TrimSpace(c.ASRModel) != "" {
			_ = writer.WriteField("model", strings.TrimSpace(c.ASRModel))
		}
		// Qwen3-ASR detects the language itself and some providers reject extra
		// OpenAI fields such as `language` / `response_format` with HTTP 400.
		// Only send `language` for the legacy generic OpenAI-compatible mode.
		if c.ASRProvider == "http" && c.ASRLanguage != "" && c.ASRLanguage != "auto" {
			_ = writer.WriteField("language", c.ASRLanguage)
		}
		if err := writer.Close(); err != nil {
			return "", err
		}
		url := TranscriptionEndpoint(c.ASRBaseURL)
		if url == "" {
			return "", errors.New("未配置语音识别接口地址")
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, &body)
		if err != nil {
			return "", err
		}
		req.Header.Set("Content-Type", writer.FormDataContentType())
		if c.ASRAPIKey != "" {
			req.Header.Set("Authorization", "Bearer "+c.ASRAPIKey)
		}
		client := &http.Client{Timeout: 180 * time.Second}
		resp, err := client.Do(req)
		if err != nil {
			if ctx.Err() != nil || strings.Contains(strings.ToLower(err.Error()), "timeout") || strings.Contains(strings.ToLower(err.Error()), "deadline") {
				return "", errors.New("语音识别请求超时，请检查网络后重试")
			}
			return "", errors.New("无法连接语音识别接口，请检查接口地址和网络")
		}
		defer resp.Body.Close()
		respBody, _ := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			var errBody struct {
				Code    int    `json:"code"`
				Message string `json:"message"`
				Error   any    `json:"error"`
			}
			_ = json.Unmarshal(respBody, &errBody)
			msg := strings.TrimSpace(errBody.Message)
			if msg == "" {
				switch v := errBody.Error.(type) {
				case string:
					msg = strings.TrimSpace(v)
				case map[string]any:
					if m, ok := v["message"].(string); ok {
						msg = strings.TrimSpace(m)
					}
				}
			}
			lowerMsg := strings.ToLower(msg)
			switch resp.StatusCode {
			case 401, 403:
				return "", errors.New("语音识别 API Key 无效或无权限，请检查接口地址、密钥与模型配置")
			case 429:
				return "", errors.New("语音识别接口调用频率或额度受限，请稍后重试")
			case 503, 504:
				return "", errors.New("语音识别服务暂时繁忙，请稍后重试")
			}
			if strings.Contains(lowerMsg, "model does not exist") || strings.Contains(lowerMsg, "model_not_found") ||
				strings.Contains(lowerMsg, "invalid model") || strings.Contains(lowerMsg, "model not found") ||
				strings.Contains(msg, "模型不存在") {
				return "", errors.New("语音识别模型不存在，请检查模型名称（例如 Qwen/Qwen3-ASR-1.7B）")
			}
			if msg == "" {
				msg = strings.TrimSpace(string(respBody))
			}
			if len(msg) > 300 {
				msg = msg[:300]
			}
			if resp.StatusCode >= 500 {
				return "", fmt.Errorf("语音识别服务暂时不可用（%d），请稍后重试", resp.StatusCode)
			}
			if resp.StatusCode == 400 || resp.StatusCode == 404 || resp.StatusCode == 422 {
				return "", fmt.Errorf("语音识别接口拒绝了请求（%d）：%s", resp.StatusCode, msg)
			}
			return "", fmt.Errorf("语音识别接口返回 %d：%s", resp.StatusCode, msg)
		}
		return parseTranscriptionBody(respBody)
	case "sensevoice":
		inputPath := audioPath
		if !strings.HasSuffix(strings.ToLower(audioPath), ".wav") {
			ffmpeg := strings.TrimSpace(os.Getenv("ETONE_FFMPEG_PATH"))
			if ffmpeg == "" {
				ffmpeg = "ffmpeg"
			}
			wavPath := filepath.Join(filepath.Dir(audioPath), "audio16k.wav")
			conv := exec.CommandContext(ctx, ffmpeg, "-y", "-i", audioPath, "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", wavPath)
			if out, err := conv.CombinedOutput(); err == nil {
				inputPath = wavPath
			} else {
				msg := strings.TrimSpace(string(out))
				if len(msg) > 200 {
					msg = msg[len(msg)-200:]
				}
				return "", fmt.Errorf("音频转码失败（本地 SenseVoice 需要 ffmpeg）: %v %s", err, msg)
			}
		}
		if strings.TrimSpace(c.SenseVoiceWorker) != "" {
			if text, werr := transcribeWithSenseVoiceWorker(ctx, c, inputPath); werr == nil {
				return cleanSenseVoiceText(text), nil
			} else {
				log.Printf("sensevoice persistent worker failed, falling back to CLI: %v", werr)
			}
		}
		args := []string{
			"--tokens=" + c.SenseVoiceTokens,
			"--sense-voice-model=" + c.SenseVoiceModel,
			"--sense-voice-language=" + senseVoiceLanguage(c.ASRLanguage),
			"--num-threads=" + strconv.Itoa(senseVoiceWorkerThreads()),
			"--sense-voice-use-itn=1",
			"--debug=0",
			inputPath,
		}
		cmd := exec.CommandContext(ctx, c.SenseVoiceBinary, args...)
		out, err := cmd.CombinedOutput()
		if err != nil {
			msg := strings.TrimSpace(string(out))
			if len(msg) > 300 {
				msg = msg[len(msg)-300:]
			}
			return "", fmt.Errorf("本地 SenseVoice 识别失败: %v %s", err, msg)
		}
		return parseSenseVoiceOutput(string(out)), nil
	case "command":
		outBase := filepath.Join(filepath.Dir(audioPath), "whisper-out")
		_ = os.Remove(outBase + ".txt")
		inputPath := audioPath
		if !strings.HasSuffix(strings.ToLower(audioPath), ".wav") {
			ffmpeg := strings.TrimSpace(os.Getenv("ETONE_FFMPEG_PATH"))
			if ffmpeg == "" {
				ffmpeg = "ffmpeg"
			}
			wavPath := filepath.Join(filepath.Dir(audioPath), "audio16k.wav")
			conv := exec.CommandContext(ctx, ffmpeg, "-y", "-i", audioPath, "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", wavPath)
			if out, err := conv.CombinedOutput(); err == nil {
				inputPath = wavPath
			} else {
				msg := strings.TrimSpace(string(out))
				if len(msg) > 200 {
					msg = msg[len(msg)-200:]
				}
				return "", fmt.Errorf("音频转码失败（本地 Whisper 需要 ffmpeg）: %v %s", err, msg)
			}
		}
		lang := c.ASRLanguage
		if lang == "" {
			lang = "zh"
		}
		args := []string{
			"-m", c.WhisperModelPath, "-f", inputPath, "-l", lang,
			"-otxt", "-of", outBase,
			"-bs", "1", "-bo", "1", "-nth", "0.8",
		}
		if strings.HasPrefix(strings.ToLower(lang), "zh") {
			args = append(args, "--prompt", "以下是简体中文普通话会议内容，请准确转写，使用简体中文和标点。")
		}
		cmd := exec.CommandContext(ctx, c.WhisperBinary, args...)
		out, err := cmd.CombinedOutput()
		if err != nil {
			msg := strings.TrimSpace(string(out))
			if len(msg) > 300 {
				msg = msg[len(msg)-300:]
			}
			return "", fmt.Errorf("本地语音识别命令失败: %v %s", err, msg)
		}
		data, err := os.ReadFile(outBase + ".txt")
		if err != nil {
			return "", fmt.Errorf("读取语音识别结果失败: %w", err)
		}
		return strings.TrimSpace(string(data)), nil
	default:
		return "", errors.New("未配置语音识别（ASR）")
	}
}

func cleanSenseVoiceText(s string) string {
	for {
		start := strings.Index(s, "<|")
		if start < 0 {
			break
		}
		end := strings.Index(s[start+2:], "|>")
		if end < 0 {
			break
		}
		s = s[:start] + s[start+2+end+2:]
	}
	return strings.TrimSpace(s)
}

func parseSenseVoiceOutput(out string) string {
	idx := strings.LastIndex(out, `"text"`)
	if idx >= 0 {
		rest := out[idx+len(`"text"`):]
		if colon := strings.Index(rest, ":"); colon >= 0 {
			rest = strings.TrimSpace(rest[colon+1:])
			if strings.HasPrefix(rest, `"`) {
				var sb strings.Builder
				sb.WriteByte('"')
				escaped := false
				for i := 1; i < len(rest); i++ {
					ch := rest[i]
					sb.WriteByte(ch)
					if escaped {
						escaped = false
						continue
					}
					if ch == '\\' {
						escaped = true
						continue
					}
					if ch == '"' {
						break
					}
				}
				var s string
				if json.Unmarshal([]byte(sb.String()), &s) == nil {
					return cleanSenseVoiceText(s)
				}
			}
		}
	}
	lines := strings.Split(out, "\n")
	for i := len(lines) - 1; i >= 0; i-- {
		t := strings.TrimSpace(lines[i])
		if t == "" || strings.HasPrefix(t, "sherpa-onnx") || strings.HasPrefix(t, "--") ||
			strings.HasPrefix(t, "Started") || strings.HasPrefix(t, "Done") || strings.Contains(t, `"timestamps"`) {
			continue
		}
		return cleanSenseVoiceText(t)
	}
	return ""
}

// WithLiveWhisper picks the best locally downloaded model for realtime meeting
// chunks. Base is the sweet spot (about 5s per chunk on CPU with good accuracy);
// Small takes ~18s per invocation and causes 30-60s transcript lag.
// Falls back to Small and then Tiny when Base is not installed.
func (c Config) WithLiveWhisper(dataDir string) Config {
	if c.ASRProvider != "command" {
		return c
	}
	base := filepath.Join(dataDir, "models", "whisper")
	for _, name := range []string{"ggml-base-q5_1.bin", "ggml-small-q5_1.bin", "ggml-tiny-q5_1.bin"} {
		p := filepath.Join(base, name)
		if st, err := os.Stat(p); err == nil && !st.IsDir() && st.Size() > 0 {
			if abs, err := filepath.Abs(p); err == nil {
				p = abs
			}
			c.WhisperModelPath = p
			return c
		}
	}
	return c
}

// Summarize calls an OpenAI-compatible /chat/completions endpoint to produce
// meeting minutes from the speaker-labelled transcript.
func (c Config) Summarize(ctx context.Context, transcript string) (string, error) {
	if !c.LLMReady() {
		return "", errors.New("未配置大模型（LLM）")
	}
	systemPrompt := "你是一名专业的中文会议纪要助手。根据带发言人的会议逐字记录，输出结构化的会议纪要，使用 Markdown 格式：\n" +
		"## 会议摘要\n用 2-4 句话概括会议主题与结论。\n" +
		"## 讨论要点\n- 要点...\n" +
		"## 待办事项\n- [ ] 事项（负责人，若有）\n" +
		"要求：只基于记录内容，不要编造；如果记录信息不足，请如实说明。"
	return c.chatCompletion(ctx, systemPrompt, transcript, 900)
}

// SummaryContext carries meeting metadata used to disambiguate ASR output.
type SummaryContext struct {
	MeetingTitle string
	Participants []string
}

// SummarizeUpdate incrementally updates meeting minutes from a compact chat
// completion call: previous summary + only the new transcript delta. This keeps
// input/output tokens small and latency low (no agent / no full transcript
// re-send except the very first call).
func (c Config) SummarizeUpdate(ctx context.Context, previousSummary, deltaTranscript string, final bool, sctx SummaryContext) (string, error) {
	if !c.LLMReady() {
		return "", errors.New("未配置大模型（LLM）")
	}
	roster := []string{}
	seen := map[string]bool{}
	for _, name := range sctx.Participants {
		name = strings.TrimSpace(name)
		if name != "" && !seen[name] {
			seen[name] = true
			roster = append(roster, name)
		}
	}
	rosterText := "（未提供）"
	if len(roster) > 0 {
		rosterText = truncateRunes(strings.Join(roster, "、"), 400)
	}
	title := strings.TrimSpace(sctx.MeetingTitle)
	if title == "" {
		title = "会议"
	}
	systemPrompt := "你是专业、严谨的中文会议纪要助手，需要从口语化、可能有同音字/错别字错误的实时语音转写中提炼准确、简洁、可执行的会议纪要。\n" +
		"必须遵守以下规则：\n" +
		"1. 参会人员名单是唯一权威姓名表：" + rosterText + "。转写中若出现与名单中某人同音、近音或形近的姓名/错字（例如“刘阳”对应名单中的“刘洋”），必须结合上下文纠正为名单中的正确姓名；不得创造名单之外的人名。在纪要正文中提到任何参会人员时，必须统一写成 `@姓名`（例如 `@刘洋`、`@super admin`），包括摘要、讨论要点、待办事项；不要给名单外的人加 @。\n" +
		"2. 准确理解并保留「指派/分工/承诺」的主体和方向：谁指派/要求谁在什么时间前完成什么、谁承诺做什么、谁负责哪个事项。严禁把指派双方写反，严禁把 A 指派给 B 的任务写成 B 指派给 A。\n" +
		"3. 只基于转写与已有纪要整理，不得编造；听不清或无法确认的内容标注「待确认」。与会议主题无关的念诗、玩梗、测试录音、闲聊不要当作正式结论，可忽略。\n" +
		"4. 保留已有正确内容，把新增信息合并/补充进对应小节，不重复、不整篇重写。不同事项、请求、指派或承诺必须拆成各自独立的条目，不得合并或遗漏；即使新增发言很短，只要包含工作安排、请求、问题或承诺，也必须完整纳入。\n"
	if final {
		systemPrompt += "5. 这是会议结束后的最终整理：基于完整会议记录逐项核对，补全所有遗漏并合并新增内容，输出最终版 Markdown（一般不超过 650 字；事项较多时可适当展开，以完整覆盖所有事项为优先），使用小节：## 会议摘要（1-2 句总览全部主要议题）、## 讨论要点（每个独立议题/请求/安排一条 `- `，写清由谁向谁提出或指派）、## 待办事项（每个独立行动项一条 `- [ ] 事项（负责人：@姓名，明确截止时间；如明确由谁指派可注明）`，没有则省略）。"
	} else {
		systemPrompt += "5. 这是会议进行中的阶段纪要：只做增量补充，输出精简 Markdown（一般不超过 450 字；事项较多时可适当展开，以完整覆盖为准），使用小节：## 会议摘要（1-2 句）、## 讨论要点（每个独立事项一条 `- `）、## 待办事项（- [ ] 事项（负责人：@姓名），没有则省略）。"
	}
	prev := truncateRunes(strings.TrimSpace(previousSummary), 1800)
	delta := truncateRunes(strings.TrimSpace(deltaTranscript), 2600)
	if prev == "" {
		prev = "（暂无）"
	}
	userPrompt := "会议主题：" + title +
		"\n参会人员（权威姓名表）：" + rosterText +
		"\n\n已有纪要：\n" + prev +
		"\n\n新增发言（格式：说话人：内容，请结合参会名单纠正同音人名）：\n" + delta
	// Reasoning models spend part of max_tokens on hidden reasoning before the
	// visible answer, so keep a generous budget covering both.
	return c.chatCompletion(ctx, systemPrompt, userPrompt, 16384)
}

// SummarizeRebuild builds a complete meeting summary from the entire transcript
// (used both for the final summary after a meeting ends and for manual
// "重新整理"). The existing summary is kept as a baseline so previously
// captured items are never dropped, and the model is required to enumerate
// every distinct topic, request, assignment and commitment.
func (c Config) SummarizeRebuild(ctx context.Context, previousSummary, fullTranscript string, sctx SummaryContext) (string, error) {
	if !c.LLMReady() {
		return "", errors.New("未配置大模型（LLM）")
	}
	roster := []string{}
	seen := map[string]bool{}
	for _, name := range sctx.Participants {
		name = strings.TrimSpace(name)
		if name != "" && !seen[name] {
			seen[name] = true
			roster = append(roster, name)
		}
	}
	rosterText := "（未提供）"
	if len(roster) > 0 {
		rosterText = truncateRunes(strings.Join(roster, "、"), 400)
	}
	title := strings.TrimSpace(sctx.MeetingTitle)
	if title == "" {
		title = "会议"
	}
	systemPrompt := "你是专业、严谨的中文会议纪要助手，需要从口语化、可能有同音字/错别字错误的完整会议转写中整理出准确、完整、可执行的会议纪要。\n" +
		"必须遵守以下规则：\n" +
		"1. 参会人员名单是唯一权威姓名表：" + rosterText + "。转写中若出现与名单中某人同音、近音或形近的姓名/错字（例如“刘阳”对应名单中的“刘洋”），必须结合上下文纠正为名单中的正确姓名；不得创造名单之外的人名。在纪要正文中提到任何参会人员时，必须统一写成 `@姓名`（例如 `@刘洋`、`@super admin`），包括摘要、讨论要点、待办事项；不要给名单外的人加 @。\n" +
		"2. 准确理解并保留「指派/分工/承诺/提问/回应」的主体和方向：谁指派/要求谁在什么时间前完成什么、谁向谁提出什么请求或问题、谁承诺做什么、谁负责哪个事项。严禁把双方写反，严禁把 A 指派给 B 的任务写成 B 指派给 A；反问、质疑、请求推进工作也要写清是谁向谁提出。\n" +
		"3. 只基于完整发言记录与已有纪要整理，不得编造；听不清或无法确认的内容标注「待确认」。与会议主题无关的念诗、玩梗、测试录音、简短寒暄不要当作正式结论，可忽略。\n" +
		"4. 这是对整场会议的完整整理（重新整理/最终纪要），不是一句话概括：必须逐条梳理完整发言记录中出现的每一个不同议题、工作安排、请求、分工、指派、承诺、计划及待确认问题，以及对应的主体、对象和时间。不同事项必须各自独立成条，不得合并省略，不得因为篇幅而丢弃任何事项。\n" +
		"5. 已有纪要中正确且仍被发言支持的内容必须保留并合并；发现遗漏要补全，发现错误要纠正，不得整篇丢弃已有内容。\n" +
		"6. 输出 Markdown，使用小节：## 会议摘要（1-2 句总览全部主要议题）、## 讨论要点（每个独立事项一条 `- `，按发言顺序或主题排列，写清“谁向谁提出/谁要求谁/谁承诺什么”）、## 待办事项（每个独立行动项一条 `- [ ] 事项（负责人：@姓名，明确截止时间；如明确由谁指派可注明）`，没有则省略）。\n" +
		"7. 总字数一般不超过 650 字；如果事项较多，以完整覆盖所有事项为优先，可适当展开。"
	prev := truncateRunes(strings.TrimSpace(previousSummary), 4000)
	full := truncateRunes(strings.TrimSpace(fullTranscript), 56000)
	if prev == "" {
		prev = "（暂无）"
	}
	userPrompt := "会议主题：" + title +
		"\n参会人员（权威姓名表）：" + rosterText +
		"\n\n已有纪要（请保留其中正确的内容，并补全遗漏、纠正错误）：\n" + prev +
		"\n\n完整发言记录（会议开始至今，请逐条梳理全部议题，结合参会名单纠正同音人名）：\n" + full
	return c.chatCompletion(ctx, systemPrompt, userPrompt, 32768)
}

// ExtractedTodo is one structured candidate produced from the final meeting
// summary. Dates are resolved later by server-side deterministic rules; the
// model only reports the raw time expressions it actually saw.
type ExtractedTodo struct {
	Title       string `json:"title"`
	Description string `json:"description"`
	Location    string `json:"location"`
	Assignee    string `json:"assignee_name"`
	DueText     string `json:"due_text"`
	TimeStart   string `json:"time_start"`
	TimeEnd     string `json:"time_end"`
	SourceQuote string `json:"source_quote"`
}

// ExtractMeetingTodos does one pure chat completion with a strict JSON schema.
// It is not an agent: no tools, no planning, no writes; the server validates
// every field before persisting a candidate record.
func (c Config) ExtractMeetingTodos(ctx context.Context, summary string, sctx SummaryContext, meetingDateLabel string) ([]ExtractedTodo, error) {
	if !c.LLMReady() {
		return nil, errors.New("未配置大模型（LLM）")
	}
	roster := []string{}
	seen := map[string]bool{}
	for _, name := range sctx.Participants {
		name = strings.TrimSpace(name)
		if name != "" && !seen[name] {
			seen[name] = true
			roster = append(roster, name)
		}
	}
	rosterText := "（未提供）"
	if len(roster) > 0 {
		rosterText = truncateRunes(strings.Join(roster, "、"), 400)
	}
	title := strings.TrimSpace(sctx.MeetingTitle)
	if title == "" {
		title = "会议"
	}
	summary = strings.TrimSpace(summary)
	if summary == "" {
		return nil, errors.New("会议纪要为空")
	}
	systemPrompt := "你是严谨的会议待办结构化提取助手。只从给定的最终会议纪要中抽取明确的待办/安排/承诺，输出严格 JSON，不要输出 Markdown 代码块或任何解释。\n" +
		"必须遵守以下规则：\n" +
		"1. 只抽取，不推测、不扩写、不补全。纪要没有写明的负责人、地点、时间必须留空；严禁创造名单之外的人名或编造背景。\n" +
		"2. 参会人员名单是唯一权威姓名表：" + rosterText + "。assignee_name 必须是名单中的姓名；同音/近音错字按名单纠正；无法唯一确定负责人时留空。\n" +
		"3. due_text 只能摘录纪要中实际出现的时间表达（如“明天”“后天”“周五前”“10:30-11:00”“待确认”），不要自行换算成具体日期；没有时间写 \"\"。\n" +
		"4. time_start / time_end 只在纪要明确写出具体时刻时填写 24 小时制 HH:MM（例如 14:30），否则留空；不清楚就留空，不要猜。\n" +
		"5. 不同事项拆成独立条目，不要把多个独立任务合并；同一事项不要重复输出。纯讨论、背景、寒暄、念诗、玩梗、测试录音、没有具体动作的模糊方向不要抽取。\n" +
		"6. source_quote 必须逐字引用纪要中包含该事项的原文片段，方便服务端校验和溯源；找不到原文佐证的事项不要输出。\n" +
		"7. description 只做忠实简述，location 只在纪要明确写出地点时填写，不得添加纪要外信息。\n" +
		"8. 敏感事项保持原词，不扩写，不联想到纪要之外的信息。\n" +
		"9. 最多输出 30 条；没有待办时输出 {\"todos\":[]}。\n" +
		"输出格式：{\"todos\":[{\"title\":\"...\",\"description\":\"...\",\"location\":\"...\",\"assignee_name\":\"...\",\"due_text\":\"...\",\"time_start\":\"\",\"time_end\":\"\",\"source_quote\":\"...\"}]}"
	userPrompt := "会议主题：" + title +
		"\n会议日期：" + meetingDateLabel +
		"\n参会人员（权威姓名表）：" + rosterText +
		"\n\n最终会议纪要：\n" + truncateRunes(summary, 20000)
	raw, err := c.chatCompletion(ctx, systemPrompt, userPrompt, 8192)
	if err != nil {
		return nil, err
	}
	raw = strings.TrimSpace(raw)
	if strings.HasPrefix(raw, "```") {
		if idx := strings.Index(raw, "\n"); idx >= 0 {
			raw = raw[idx+1:]
		}
		if idx := strings.LastIndex(raw, "```"); idx >= 0 {
			raw = raw[:idx]
		}
	}
	start := strings.Index(raw, "{")
	end := strings.LastIndex(raw, "}")
	if start < 0 || end <= start {
		return nil, errors.New("大模型未返回有效的待办 JSON")
	}
	var parsed struct {
		Todos []ExtractedTodo `json:"todos"`
	}
	if err := json.Unmarshal([]byte(raw[start:end+1]), &parsed); err != nil {
		return nil, fmt.Errorf("解析待办 JSON 失败: %w", err)
	}
	if len(parsed.Todos) > 30 {
		parsed.Todos = parsed.Todos[:30]
	}
	return parsed.Todos, nil
}

func truncateRunes(s string, max int) string {
	r := []rune(s)
	if len(r) <= max {
		return s
	}
	return string(r[:max]) + "…"
}

func (c Config) chatCompletion(ctx context.Context, systemPrompt, userPrompt string, maxTokens int) (string, error) {
	url := strings.TrimRight(c.LLMBaseURL, "/") + "/chat/completions"
	client := &http.Client{Timeout: 120 * time.Second}
	// Reasoning models may spend the whole initial budget on hidden reasoning
	// and return empty/truncated content with finish_reason="length". Retry once
	// with a doubled budget (up to 32768, verified accepted by the provider).
	const maxBudget = 32768
	budgets := []int{maxTokens}
	if maxTokens < maxBudget {
		second := maxTokens * 2
		if second > maxBudget {
			second = maxBudget
		}
		budgets = append(budgets, second)
	}
	var lastErr error
	for attempt, budget := range budgets {
		payload := map[string]any{
			"model":       c.LLMModel,
			"temperature": 0.2,
			"stream":      false,
			"max_tokens":  budget,
			"messages": []map[string]string{
				{"role": "system", "content": systemPrompt},
				{"role": "user", "content": userPrompt},
			},
		}
		raw, _ := json.Marshal(payload)
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(raw))
		if err != nil {
			return "", err
		}
		req.Header.Set("Content-Type", "application/json")
		if c.LLMAPIKey != "" {
			req.Header.Set("Authorization", "Bearer "+c.LLMAPIKey)
		}
		resp, err := client.Do(req)
		if err != nil {
			return "", fmt.Errorf("调用大模型接口失败: %w", err)
		}
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
		resp.Body.Close()
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			msg := strings.TrimSpace(string(body))
			if len(msg) > 300 {
				msg = msg[:300]
			}
			return "", fmt.Errorf("大模型接口返回 %d: %s", resp.StatusCode, msg)
		}
		var out struct {
			Choices []struct {
				FinishReason string `json:"finish_reason"`
				Message      struct {
					Content          string `json:"content"`
					ReasoningContent string `json:"reasoning_content"`
				} `json:"message"`
			} `json:"choices"`
		}
		if err := json.Unmarshal(body, &out); err != nil {
			return "", fmt.Errorf("解析大模型响应失败: %w", err)
		}
		if len(out.Choices) == 0 {
			return "", errors.New("大模型未返回内容")
		}
		choice := out.Choices[0]
		content := strings.TrimSpace(choice.Message.Content)
		if choice.FinishReason == "length" {
			if attempt < len(budgets)-1 {
				lastErr = fmt.Errorf("大模型输出被截断（token 上限 %d）", budget)
				continue
			}
			if content == "" {
				return "", fmt.Errorf("大模型思考内容用尽输出额度（token 上限 %d），未生成正文", budget)
			}
			return "", fmt.Errorf("大模型输出被截断（token 上限 %d），未采用不完整结果", budget)
		}
		if content == "" {
			return "", errors.New("大模型返回空内容")
		}
		return content, nil
	}
	if lastErr != nil {
		return "", lastErr
	}
	return "", errors.New("大模型返回空内容")
}
