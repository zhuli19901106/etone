package api

import (
	"archive/zip"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"time"

	"etone/server/internal/ai"
)

const asrDownloadStallTimeout = 30 * time.Second

var errDownloadStalled = errors.New("下载超时（长时间无数据），请重试")

var asrHTTPClient = &http.Client{
	Transport: &http.Transport{
		Proxy: http.ProxyFromEnvironment,
		DialContext: (&net.Dialer{
			Timeout:   15 * time.Second,
			KeepAlive: 30 * time.Second,
		}).DialContext,
		ForceAttemptHTTP2:     false,
		TLSHandshakeTimeout:   15 * time.Second,
		ResponseHeaderTimeout: 20 * time.Second,
		IdleConnTimeout:       60 * time.Second,
		ExpectContinueTimeout: 2 * time.Second,
	},
}

const (
	senseVoiceRuntimeVersion = "v2.0.4"
	senseVoiceModelID        = "sensevoice-small"
	senseVoiceRuntimeBytes   = int64(28743711)
	senseVoiceCoreBytes      = int64(18346926)
	senseVoiceModelBytes     = int64(239233841)
	senseVoiceTokensBytes    = int64(315894)
)

// PyPI wheels are zip containers: sherpa-onnx-bin holds the offline CLI exe and
// sherpa-onnx-core holds the matching ONNX Runtime / C API DLLs.
var senseVoiceRuntimeBinURLs = []string{
	"https://pypi.tuna.tsinghua.edu.cn/packages/5e/bf/f3b28c07d853841d163e5e9a4b4b8fbdf12fae46ac27709b1830ad52ab0b/sherpa_onnx_bin-2.0.4-py3-none-win_amd64.whl",
	"https://files.pythonhosted.org/packages/5e/bf/f3b28c07d853841d163e5e9a4b4b8fbdf12fae46ac27709b1830ad52ab0b/sherpa_onnx_bin-2.0.4-py3-none-win_amd64.whl",
}

var senseVoiceRuntimeCoreURLs = []string{
	"https://pypi.tuna.tsinghua.edu.cn/packages/17/1c/c257f40d17c228c627961f7d65fbb2aa4397c7393cb6779b99eeb32f9947/sherpa_onnx_core-2.0.4-py3-none-win_amd64.whl",
	"https://files.pythonhosted.org/packages/17/1c/c257f40d17c228c627961f7d65fbb2aa4397c7393cb6779b99eeb32f9947/sherpa_onnx_core-2.0.4-py3-none-win_amd64.whl",
}

var senseVoiceModelBaseURLs = []string{
	"https://www.modelscope.cn/models/chriscrs/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17/resolve/master/",
	"https://modelscope.cn/models/chriscrs/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17/resolve/master/",
}

type ASRModelSpec struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Description string `json:"description"`
	SizeMB      int    `json:"size_mb"`
	FileName    string `json:"file_name"`
}

var senseVoiceModelSpec = ASRModelSpec{
	ID:          senseVoiceModelID,
	Name:        "SenseVoice Small",
	Description: "本地离线识别，支持中文、英文、粤语、日语、韩语；带标点、速度快，不消耗外部 API 额度",
	SizeMB:      228,
	FileName:    "model.int8.onnx",
}

type ASRDownloadState struct {
	Status     string `json:"status"` // downloading | done | error
	Downloaded int64  `json:"downloaded"`
	Total      int64  `json:"total"`
	Percent    int    `json:"percent"`
	Error      string `json:"error"`
}

type ASRRuntimeView struct {
	Installed bool              `json:"installed"`
	Path      string            `json:"path"`
	Version   string            `json:"version"`
	State     *ASRDownloadState `json:"state,omitempty"`
}

type ASRModelView struct {
	ID          string            `json:"id"`
	Name        string            `json:"name"`
	Description string            `json:"description"`
	SizeMB      int               `json:"size_mb"`
	FileName    string            `json:"file_name"`
	Downloaded  bool              `json:"downloaded"`
	SizeBytes   int64             `json:"size_bytes"`
	Active      bool              `json:"active"`
	State       *ASRDownloadState `json:"state,omitempty"`
}

func (s *Server) senseVoiceDir() string {
	if v := strings.TrimSpace(os.Getenv("ETONE_SENSEVOICE_DIR")); v != "" {
		return v
	}
	base := s.DataDir
	if strings.TrimSpace(base) == "" {
		base = "./data"
	}
	return filepath.Join(base, "models", "sensevoice")
}

func (s *Server) senseVoiceRuntimeDir() string {
	return filepath.Join(s.senseVoiceDir(), "runtime")
}

func senseVoiceBinaryName() string {
	if runtime.GOOS == "windows" {
		return "sherpa-onnx-offline.exe"
	}
	return "sherpa-onnx-offline"
}

func (s *Server) senseVoiceRuntimeBinary() string {
	exe := senseVoiceBinaryName()
	for _, cand := range []string{
		filepath.Join(s.senseVoiceRuntimeDir(), exe),
		filepath.Join(s.senseVoiceDir(), exe),
	} {
		if st, err := os.Stat(cand); err == nil && !st.IsDir() && st.Size() > 0 {
			if runtime.GOOS == "windows" {
				if fileSizeOrZero(filepath.Join(filepath.Dir(cand), "onnxruntime.dll")) == 0 ||
					fileSizeOrZero(filepath.Join(filepath.Dir(cand), "sherpa-onnx-c-api.dll")) == 0 {
					continue
				}
			} else if runtime.GOOS == "linux" {
				if fileSizeOrZero(filepath.Join(filepath.Dir(cand), "libonnxruntime.so")) == 0 ||
					fileSizeOrZero(filepath.Join(filepath.Dir(cand), "libsherpa-onnx-c-api.so")) == 0 {
					continue
				}
			}
			return cand
		}
	}
	return ""
}

func (s *Server) senseVoiceModelPath() string {
	return filepath.Join(s.senseVoiceDir(), senseVoiceModelSpec.FileName)
}

func (s *Server) senseVoiceTokensPath() string {
	return filepath.Join(s.senseVoiceDir(), "tokens.txt")
}

func (s *Server) senseVoiceModelDownloaded() bool {
	return fileSizeOrZero(s.senseVoiceModelPath()) > 0 && fileSizeOrZero(s.senseVoiceTokensPath()) > 0
}

func fileSizeOrZero(path string) int64 {
	if st, err := os.Stat(path); err == nil && !st.IsDir() {
		return st.Size()
	}
	return 0
}

func (s *Server) asrState(key string) *ASRDownloadState {
	s.asrMu.Lock()
	defer s.asrMu.Unlock()
	st, ok := s.asrDownloads[key]
	if !ok {
		return nil
	}
	cp := *st
	return &cp
}

func (s *Server) setASRState(key string, st *ASRDownloadState) {
	s.asrMu.Lock()
	s.asrDownloads[key] = st
	s.asrMu.Unlock()
}

func (s *Server) updateASRProgress(key string, downloaded, total, expected int64) {
	s.asrMu.Lock()
	defer s.asrMu.Unlock()
	st, ok := s.asrDownloads[key]
	if !ok || st.Status != "downloading" {
		return
	}
	st.Downloaded = downloaded
	if total > 0 {
		st.Total = total
	} else if expected > 0 {
		st.Total = expected
	}
	if st.Total > 0 {
		pct := int(float64(downloaded) / float64(st.Total) * 100)
		if pct > 99 && downloaded < st.Total {
			pct = 99
		}
		if pct > 100 {
			pct = 100
		}
		st.Percent = pct
	}
}

// downloadFromURLs downloads dst using the list of mirror URLs. It supports
// resuming from a partial ".part" file and a per-read stall watchdog.
func downloadFromURLs(ctx context.Context, urls []string, dst string, key string, s *Server, expected int64) error {
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}
	part := dst + ".part"
	if fileSizeOrZero(part) == 0 {
		_ = os.Remove(part)
	}
	var lastErr error
	for round := 0; round < 2; round++ {
		for _, url := range urls {
			stagnant := 0
			for attempt := 0; attempt < 10; attempt++ {
				before := fileSizeOrZero(part)
				done, err := downloadAttempt(ctx, url, part, dst, key, s, expected)
				if done {
					return nil
				}
				if err != nil {
					lastErr = err
				}
				after := fileSizeOrZero(part)
				if ctx.Err() != nil {
					return ctx.Err()
				}
				if after == 0 {
					break
				}
				if after <= before {
					stagnant++
					if stagnant >= 2 {
						break
					}
				} else {
					stagnant = 0
				}
			}
		}
	}
	if lastErr == nil {
		lastErr = errors.New("没有可用的下载源")
	}
	return lastErr
}

func downloadAttempt(ctx context.Context, url, part, dst, key string, s *Server, expected int64) (bool, error) {
	offset := fileSizeOrZero(part)
	attemptCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	var lastActivity atomic.Int64
	lastActivity.Store(time.Now().UnixNano())
	stopWatch := make(chan struct{})
	go func() {
		ticker := time.NewTicker(2 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-stopWatch:
				return
			case <-ticker.C:
				if time.Since(time.Unix(0, lastActivity.Load())) > asrDownloadStallTimeout {
					cancel()
					return
				}
			}
		}
	}()
	defer close(stopWatch)

	req, err := http.NewRequestWithContext(attemptCtx, http.MethodGet, url, nil)
	if err != nil {
		return false, err
	}
	req.Header.Set("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) etone-asr-downloader/1.0")
	req.Header.Set("Accept", "*/*")
	if offset > 0 {
		req.Header.Set("Range", fmt.Sprintf("bytes=%d-", offset))
	}
	resp, err := asrHTTPClient.Do(req)
	if err != nil {
		if attemptCtx.Err() != nil && ctx.Err() == nil {
			return false, errDownloadStalled
		}
		return false, err
	}
	defer resp.Body.Close()

	total := expected
	appendMode := false
	switch {
	case resp.StatusCode == http.StatusPartialContent && offset > 0:
		appendMode = true
		if resp.ContentLength > 0 {
			total = offset + resp.ContentLength
		}
	case resp.StatusCode == http.StatusOK:
		offset = 0
		if resp.ContentLength > 0 {
			total = resp.ContentLength
		}
	case resp.StatusCode == http.StatusRequestedRangeNotSatisfiable && offset > 0:
		_ = os.Remove(part)
		return false, errors.New("断点续传位置已失效，正在重新下载")
	case resp.StatusCode < 200 || resp.StatusCode >= 300:
		return false, fmt.Errorf("HTTP %d", resp.StatusCode)
	default:
		if resp.ContentLength > 0 {
			total = offset + resp.ContentLength
		}
	}
	if total <= 0 {
		total = expected
	}
	flags := os.O_CREATE | os.O_WRONLY
	if appendMode {
		flags |= os.O_APPEND
	} else {
		flags |= os.O_TRUNC
	}
	f, err := os.OpenFile(part, flags, 0o644)
	if err != nil {
		return false, err
	}
	downloaded := offset
	s.updateASRProgress(key, downloaded, total, expected)
	lastActivity.Store(time.Now().UnixNano())
	buf := make([]byte, 64*1024)
	var readErr error
	for {
		n, rerr := resp.Body.Read(buf)
		if n > 0 {
			if _, werr := f.Write(buf[:n]); werr != nil {
				readErr = werr
				break
			}
			downloaded += int64(n)
			lastActivity.Store(time.Now().UnixNano())
			s.updateASRProgress(key, downloaded, total, expected)
		}
		if rerr == io.EOF {
			break
		}
		if rerr != nil {
			readErr = rerr
			break
		}
	}
	f.Close()
	if readErr != nil {
		if attemptCtx.Err() != nil && ctx.Err() == nil {
			return false, errDownloadStalled
		}
		return false, readErr
	}
	if total > 0 && downloaded < total {
		return false, fmt.Errorf("下载不完整（%d/%d 字节）", downloaded, total)
	}
	if downloaded == 0 {
		return false, errors.New("下载内容为空")
	}
	if err := os.Rename(part, dst); err != nil {
		return false, err
	}
	return true, nil
}

// extractZipFiltered extracts files accepted by keep from a zip/wheel into
// dstDir, flattening paths. It never writes outside dstDir.
func extractZipFiltered(archivePath, dstDir string, keep func(base string) bool) error {
	reader, err := zip.OpenReader(archivePath)
	if err != nil {
		return err
	}
	defer reader.Close()
	if err := os.MkdirAll(dstDir, 0o755); err != nil {
		return err
	}
	count := 0
	for _, f := range reader.File {
		if f.FileInfo().IsDir() {
			continue
		}
		base := filepath.Base(f.Name)
		if base == "" || base == "." || base == ".." || strings.Contains(base, "..") {
			continue
		}
		if keep != nil && !keep(base) {
			continue
		}
		src, err := f.Open()
		if err != nil {
			return err
		}
		outPath := filepath.Join(dstDir, base)
		dst, err := os.OpenFile(outPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755)
		if err != nil {
			src.Close()
			return err
		}
		if _, err := io.Copy(dst, src); err != nil {
			dst.Close()
			src.Close()
			return err
		}
		dst.Close()
		src.Close()
		count++
	}
	if count == 0 {
		return errors.New("压缩包中没有找到所需文件")
	}
	return nil
}

func (s *Server) handleGetASRModels(w http.ResponseWriter, r *http.Request) {
	if !s.requirePlatformAdmin(w, r) {
		return
	}
	s.asrMu.Lock()
	runtimeState := s.copyStateLocked("runtime")
	var modelState *ASRDownloadState
	if st, ok := s.asrDownloads["model:"+senseVoiceModelID]; ok {
		cp := *st
		modelState = &cp
	}
	s.asrMu.Unlock()

	cfg := ai.Load(r.Context(), s.DB, s.DataDir)
	runtimeBinary := s.senseVoiceRuntimeBinary()
	runtimeView := ASRRuntimeView{
		Installed: runtimeBinary != "",
		Path:      runtimeBinary,
		Version:   senseVoiceRuntimeVersion,
		State:     runtimeState,
	}
	if !runtimeView.Installed && runtimeView.State == nil {
		runtimeView.State = &ASRDownloadState{Status: "idle"}
	}
	size := fileSizeOrZero(s.senseVoiceModelPath())
	downloaded := s.senseVoiceModelDownloaded()
	active := cfg.ASRProvider == "sensevoice" && downloaded && runtimeBinary != ""
	activeID := ""
	if active {
		activeID = senseVoiceModelID
	}
	st := modelState
	if st == nil {
		if downloaded {
			st = &ASRDownloadState{Status: "done", Downloaded: size, Total: size, Percent: 100}
		} else {
			st = &ASRDownloadState{Status: "idle"}
		}
	}
	model := ASRModelView{
		ID: senseVoiceModelSpec.ID, Name: senseVoiceModelSpec.Name, Description: senseVoiceModelSpec.Description,
		SizeMB: senseVoiceModelSpec.SizeMB, FileName: senseVoiceModelSpec.FileName,
		Downloaded: downloaded, SizeBytes: size, Active: active, State: st,
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"runtime":         runtimeView,
		"models":          []ASRModelView{model},
		"active_model_id": activeID,
		"platform":        runtime.GOOS,
	})
}

func (s *Server) copyStateLocked(key string) *ASRDownloadState {
	if st, ok := s.asrDownloads[key]; ok {
		cp := *st
		return &cp
	}
	return nil
}

func (s *Server) handleDownloadASRRuntime(w http.ResponseWriter, r *http.Request) {
	if !s.requirePlatformAdmin(w, r) {
		return
	}
	if runtime.GOOS != "windows" {
		writeErr(w, http.StatusBadRequest, "当前服务端系统暂不支持一键安装 sherpa-onnx 运行组件，请手动安装并在服务器部署 SenseVoice")
		return
	}
	if s.senseVoiceRuntimeBinary() != "" {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "already": true})
		return
	}
	s.asrMu.Lock()
	if st, ok := s.asrDownloads["runtime"]; ok && st.Status == "downloading" {
		cp := *st
		s.asrMu.Unlock()
		writeJSON(w, http.StatusAccepted, cp)
		return
	}
	s.asrDownloads["runtime"] = &ASRDownloadState{Status: "downloading"}
	s.asrMu.Unlock()
	go s.downloadSenseVoiceRuntime()
	writeJSON(w, http.StatusAccepted, map[string]any{"ok": true})
}

func (s *Server) downloadSenseVoiceRuntime() {
	dir := s.senseVoiceDir()
	ctx := context.Background()
	coreArchive := filepath.Join(dir, "sherpa-onnx-core-2.0.4-win_amd64.whl")
	if err := downloadFromURLs(ctx, senseVoiceRuntimeCoreURLs, coreArchive, "runtime-core-untracked", s, senseVoiceCoreBytes); err != nil {
		_ = os.Remove(coreArchive)
		s.setASRState("runtime", &ASRDownloadState{Status: "error", Error: "运行组件下载失败：" + err.Error()})
		return
	}
	binArchive := filepath.Join(dir, "sherpa-onnx-bin-2.0.4-win_amd64.whl")
	if err := downloadFromURLs(ctx, senseVoiceRuntimeBinURLs, binArchive, "runtime", s, senseVoiceRuntimeBytes); err != nil {
		_ = os.Remove(coreArchive)
		_ = os.Remove(binArchive)
		s.setASRState("runtime", &ASRDownloadState{Status: "error", Error: "运行组件下载失败：" + err.Error()})
		return
	}
	tmpDir := s.senseVoiceRuntimeDir() + ".tmp"
	_ = os.RemoveAll(tmpDir)
	exeName := strings.ToLower(senseVoiceBinaryName())
	keep := func(base string) bool {
		lower := strings.ToLower(base)
		if strings.HasSuffix(lower, ".dll") {
			return true
		}
		return lower == exeName
	}
	if err := extractZipFiltered(coreArchive, tmpDir, keep); err != nil {
		_ = os.Remove(coreArchive)
		_ = os.Remove(binArchive)
		_ = os.RemoveAll(tmpDir)
		s.setASRState("runtime", &ASRDownloadState{Status: "error", Error: "解压运行组件失败：" + err.Error()})
		return
	}
	if err := extractZipFiltered(binArchive, tmpDir, keep); err != nil {
		_ = os.Remove(coreArchive)
		_ = os.Remove(binArchive)
		_ = os.RemoveAll(tmpDir)
		s.setASRState("runtime", &ASRDownloadState{Status: "error", Error: "解压运行组件失败：" + err.Error()})
		return
	}
	_ = os.Remove(coreArchive)
	_ = os.Remove(binArchive)
	exePath := filepath.Join(tmpDir, senseVoiceBinaryName())
	if fileSizeOrZero(exePath) == 0 {
		_ = os.RemoveAll(tmpDir)
		s.setASRState("runtime", &ASRDownloadState{Status: "error", Error: "运行包中未找到 sherpa-onnx-offline 可执行文件"})
		return
	}
	runtimeDir := s.senseVoiceRuntimeDir()
	_ = os.RemoveAll(runtimeDir)
	if err := os.Rename(tmpDir, runtimeDir); err != nil {
		_ = os.RemoveAll(tmpDir)
		s.setASRState("runtime", &ASRDownloadState{Status: "error", Error: "安装运行组件失败：" + err.Error()})
		return
	}
	if s.senseVoiceRuntimeBinary() == "" {
		s.setASRState("runtime", &ASRDownloadState{Status: "error", Error: "运行组件缺少必要的动态库（onnxruntime.dll）"})
		return
	}
	size := fileSizeOrZero(s.senseVoiceRuntimeBinary())
	s.setASRState("runtime", &ASRDownloadState{Status: "done", Downloaded: size, Total: size, Percent: 100})
}

func (s *Server) handleDownloadASRModel(w http.ResponseWriter, r *http.Request) {
	if !s.requirePlatformAdmin(w, r) {
		return
	}
	id := r.PathValue("id")
	if id != senseVoiceModelID {
		writeErr(w, http.StatusNotFound, "模型不存在")
		return
	}
	if s.senseVoiceModelDownloaded() {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "already": true})
		return
	}
	key := "model:" + senseVoiceModelID
	s.asrMu.Lock()
	if st, ok := s.asrDownloads[key]; ok && st.Status == "downloading" {
		cp := *st
		s.asrMu.Unlock()
		writeJSON(w, http.StatusAccepted, cp)
		return
	}
	s.asrDownloads[key] = &ASRDownloadState{Status: "downloading"}
	s.asrMu.Unlock()
	go func() {
		ctx := context.Background()
		if err := os.MkdirAll(s.senseVoiceDir(), 0o755); err != nil {
			s.setASRState(key, &ASRDownloadState{Status: "error", Error: "创建模型目录失败"})
			return
		}
		if fileSizeOrZero(s.senseVoiceModelPath()) == 0 {
			urls := make([]string, 0, len(senseVoiceModelBaseURLs))
			for _, base := range senseVoiceModelBaseURLs {
				urls = append(urls, base+"model.int8.onnx")
			}
			if err := downloadFromURLs(ctx, urls, s.senseVoiceModelPath(), key, s, senseVoiceModelBytes); err != nil {
				s.setASRState(key, &ASRDownloadState{Status: "error", Error: "模型下载失败：" + err.Error()})
				return
			}
		}
		if fileSizeOrZero(s.senseVoiceTokensPath()) == 0 {
			tokenURLs := make([]string, 0, len(senseVoiceModelBaseURLs))
			for _, base := range senseVoiceModelBaseURLs {
				tokenURLs = append(tokenURLs, base+"tokens.txt")
			}
			if err := downloadFromURLs(ctx, tokenURLs, s.senseVoiceTokensPath(), "model-tokens-untracked", s, senseVoiceTokensBytes); err != nil {
				s.setASRState(key, &ASRDownloadState{Status: "error", Error: "词表下载失败：" + err.Error()})
				return
			}
		}
		if fileSizeOrZero(s.senseVoiceModelPath()) == 0 || fileSizeOrZero(s.senseVoiceTokensPath()) == 0 {
			s.setASRState(key, &ASRDownloadState{Status: "error", Error: "模型文件不完整，请重试"})
			return
		}
		size := fileSizeOrZero(s.senseVoiceModelPath())
		s.setASRState(key, &ASRDownloadState{Status: "done", Downloaded: size, Total: size, Percent: 100})
	}()
	writeJSON(w, http.StatusAccepted, map[string]any{"ok": true})
}

func (s *Server) handleActivateASRModel(w http.ResponseWriter, r *http.Request) {
	if !s.requirePlatformAdmin(w, r) {
		return
	}
	id := r.PathValue("id")
	if id != senseVoiceModelID {
		writeErr(w, http.StatusNotFound, "模型不存在")
		return
	}
	if !s.senseVoiceModelDownloaded() {
		writeErr(w, http.StatusBadRequest, "请先下载 SenseVoice Small 模型文件")
		return
	}
	binaryPath := s.senseVoiceRuntimeBinary()
	if binaryPath == "" {
		writeErr(w, http.StatusBadRequest, "请先下载本地语音识别运行引擎")
		return
	}
	cfg := ai.Load(r.Context(), s.DB, s.DataDir)
	cfg.ASRProvider = "sensevoice"
	if strings.TrimSpace(cfg.ASRModel) == "" {
		cfg.ASRModel = "SenseVoiceSmall"
	}
	if strings.TrimSpace(cfg.ASRLanguage) == "" {
		cfg.ASRLanguage = "zh"
	}
	if err := ai.Save(r.Context(), s.DB, cfg); err != nil {
		writeErr(w, http.StatusInternalServerError, "启用本地语音识别失败")
		return
	}
	effective := ai.Load(r.Context(), s.DB, s.DataDir)
	writeJSON(w, http.StatusOK, toAISettingsView(effective))
}

func (s *Server) handleDeleteASRModel(w http.ResponseWriter, r *http.Request) {
	if !s.requirePlatformAdmin(w, r) {
		return
	}
	id := r.PathValue("id")
	if id != senseVoiceModelID {
		writeErr(w, http.StatusNotFound, "模型不存在")
		return
	}
	key := "model:" + senseVoiceModelID
	s.asrMu.Lock()
	st := s.asrDownloads[key]
	downloading := st != nil && st.Status == "downloading"
	if !downloading {
		delete(s.asrDownloads, key)
	}
	s.asrMu.Unlock()
	if downloading {
		writeErr(w, http.StatusBadRequest, "模型正在下载中，请稍后再试")
		return
	}
	_ = os.Remove(s.senseVoiceModelPath())
	_ = os.Remove(s.senseVoiceTokensPath())
	_ = os.Remove(s.senseVoiceModelPath() + ".part")
	cfg := ai.Load(r.Context(), s.DB, s.DataDir)
	if cfg.ASRProvider == "sensevoice" {
		cfg.ASRProvider = "disabled"
		cfg.ASRModel = ""
		_ = ai.Save(r.Context(), s.DB, cfg)
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}
