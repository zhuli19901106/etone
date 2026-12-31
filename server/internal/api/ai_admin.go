package api

import (
	"context"
	"net/http"
	"strings"

	"etone/server/internal/ai"
)

type aiSettingsView struct {
	LLMEnabled       bool   `json:"llm_enabled"`
	LLMBaseURL       string `json:"llm_base_url"`
	LLMAPIKeySet     bool   `json:"llm_api_key_set"`
	LLMModel         string `json:"llm_model"`
	ASRProvider      string `json:"asr_provider"`
	ASRBaseURL       string `json:"asr_base_url"`
	ASRAPIKeySet     bool   `json:"asr_api_key_set"`
	ASRModel         string `json:"asr_model"`
	ASRLanguage      string `json:"asr_language"`
	WhisperBinary    string `json:"whisper_binary"`
	WhisperModelPath string `json:"whisper_model_path"`
	ASRReady         bool   `json:"asr_ready"`
	LLMReady         bool   `json:"llm_ready"`
}

func toAISettingsView(cfg ai.Config) aiSettingsView {
	return aiSettingsView{
		LLMEnabled:       cfg.LLMEnabled,
		LLMBaseURL:       cfg.LLMBaseURL,
		LLMAPIKeySet:     strings.TrimSpace(cfg.LLMAPIKey) != "",
		LLMModel:         cfg.LLMModel,
		ASRProvider:      cfg.ASRProvider,
		ASRBaseURL:       cfg.ASRBaseURL,
		ASRAPIKeySet:     strings.TrimSpace(cfg.ASRAPIKey) != "",
		ASRModel:         cfg.ASRModel,
		ASRLanguage:      cfg.ASRLanguage,
		WhisperBinary:    cfg.WhisperBinary,
		WhisperModelPath: cfg.WhisperModelPath,
		ASRReady:         cfg.ASRReady(),
		LLMReady:         cfg.LLMReady(),
	}
}

func (s *Server) handleGetAISettings(w http.ResponseWriter, r *http.Request) {
	if !s.requirePlatformAdmin(w, r) {
		return
	}
	cfg := ai.Load(r.Context(), s.DB, s.DataDir)
	writeJSON(w, http.StatusOK, toAISettingsView(cfg))
}

func (s *Server) handleSaveAISettings(w http.ResponseWriter, r *http.Request) {
	if !s.requirePlatformAdmin(w, r) {
		return
	}
	existing := ai.Load(r.Context(), s.DB, s.DataDir)
	var req struct {
		LLMEnabled       bool   `json:"llm_enabled"`
		LLMBaseURL       string `json:"llm_base_url"`
		LLMAPIKey        string `json:"llm_api_key"`
		LLMModel         string `json:"llm_model"`
		ASRProvider      string `json:"asr_provider"`
		ASRBaseURL       string `json:"asr_base_url"`
		ASRAPIKey        string `json:"asr_api_key"`
		ASRModel         string `json:"asr_model"`
		ASRLanguage      string `json:"asr_language"`
		WhisperBinary    string `json:"whisper_binary"`
		WhisperModelPath string `json:"whisper_model_path"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	cfg := ai.Config{
		LLMEnabled:       req.LLMEnabled,
		LLMBaseURL:       strings.TrimRight(strings.TrimSpace(req.LLMBaseURL), "/"),
		LLMAPIKey:        existing.LLMAPIKey,
		LLMModel:         strings.TrimSpace(req.LLMModel),
		ASRProvider:      strings.ToLower(strings.TrimSpace(req.ASRProvider)),
		ASRBaseURL:       strings.TrimRight(strings.TrimSpace(req.ASRBaseURL), "/"),
		ASRAPIKey:        existing.ASRAPIKey,
		ASRModel:         strings.TrimSpace(req.ASRModel),
		ASRLanguage:      strings.TrimSpace(req.ASRLanguage),
		WhisperBinary:    strings.TrimSpace(req.WhisperBinary),
		WhisperModelPath: strings.TrimSpace(req.WhisperModelPath),
	}
	// Keys: empty means keep existing; "__CLEAR__" clears it.
	if v := strings.TrimSpace(req.LLMAPIKey); v != "" {
		if v == "__CLEAR__" {
			cfg.LLMAPIKey = ""
		} else {
			cfg.LLMAPIKey = v
		}
	}
	if v := strings.TrimSpace(req.ASRAPIKey); v != "" {
		if v == "__CLEAR__" {
			cfg.ASRAPIKey = ""
		} else {
			cfg.ASRAPIKey = v
		}
	}
	if cfg.ASRProvider == "" {
		cfg.ASRProvider = "disabled"
	}
	if cfg.ASRProvider == "builtin" || cfg.ASRProvider == "command" {
		cfg.ASRProvider = "sensevoice"
	}
	if cfg.ASRProvider != "disabled" && cfg.ASRProvider != "http" && cfg.ASRProvider != "qwen" && cfg.ASRProvider != "sensevoice" {
		writeErr(w, http.StatusBadRequest, "ASR 提供方不合法")
		return
	}
	if (cfg.ASRProvider == "http" || cfg.ASRProvider == "qwen") && cfg.ASRBaseURL == "" {
		writeErr(w, http.StatusBadRequest, "请填写语音识别接口地址（Base URL，例如 https://host/v1）")
		return
	}
	cfg.ASRModel = ai.NormalizeASRModel(cfg.ASRProvider, cfg.ASRModel)
	if cfg.ASRProvider == "qwen" && strings.TrimSpace(cfg.ASRModel) == "" {
		writeErr(w, http.StatusBadRequest, "请填写千问 3 ASR 的模型名称（例如 Qwen/Qwen3-ASR-1.7B）")
		return
	}
	if cfg.LLMEnabled && (cfg.LLMBaseURL == "" || cfg.LLMModel == "") {
		writeErr(w, http.StatusBadRequest, "启用大模型时需填写 API Base URL 和模型名称")
		return
	}
	if cfg.ASRProvider == "qwen" {
		cfg.ASRLanguage = ""
	} else if cfg.ASRLanguage == "" && cfg.ASRProvider != "http" {
		cfg.ASRLanguage = "zh"
	}
	if cfg.ASRProvider == "sensevoice" && cfg.ASRModel == "" {
		cfg.ASRModel = "SenseVoiceSmall"
	} else if cfg.ASRProvider == "disabled" && cfg.ASRModel == "" {
		cfg.ASRModel = ""
	} else if cfg.ASRModel == "" {
		cfg.ASRModel = "whisper-1"
	}
	if err := ai.Save(r.Context(), s.DB, cfg); err != nil {
		writeErr(w, http.StatusInternalServerError, "保存 AI 配置失败")
		return
	}
	effective := ai.Load(r.Context(), s.DB, s.DataDir)
	if effective.ASRProvider == "sensevoice" {
		go func() {
			ctx := context.Background()
			ai.WarmSenseVoice(ctx, effective)
		}()
	}
	writeJSON(w, http.StatusOK, toAISettingsView(effective))
}
