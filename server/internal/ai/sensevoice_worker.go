package ai

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

type senseVoiceWorkerProc struct {
	key    string
	cmd    *exec.Cmd
	stdin  io.WriteCloser
	stdout *bufio.Reader
	stderr *bytes.Buffer
	done   chan struct{}
}

var senseVoiceWorkerState struct {
	mu   sync.Mutex
	proc *senseVoiceWorkerProc
}

func findSenseVoiceWorker(binary string) string {
	exeName := "sensevoice-worker"
	if runtime.GOOS == "windows" {
		exeName += ".exe"
	}
	candidates := []string{}
	if v := strings.TrimSpace(os.Getenv("ETONE_SENSEVOICE_WORKER")); v != "" {
		if st, err := os.Stat(v); err == nil && st.IsDir() {
			v = filepath.Join(v, exeName)
		}
		candidates = append(candidates, v)
	}
	if exe, err := os.Executable(); err == nil {
		candidates = append(candidates, filepath.Join(filepath.Dir(exe), exeName))
	}
	if binary != "" {
		candidates = append(candidates, filepath.Join(filepath.Dir(binary), exeName))
	}
	for _, p := range candidates {
		if st, err := os.Stat(p); err == nil && !st.IsDir() && st.Size() > 0 {
			if abs, err := filepath.Abs(p); err == nil {
				return abs
			}
			return p
		}
	}
	return ""
}

func senseVoiceWorkerThreads() int {
	if v := strings.TrimSpace(os.Getenv("ETONE_SENSEVOICE_THREADS")); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			if n > 16 {
				n = 16
			}
			return n
		}
	}
	return 4
}

func (p *senseVoiceWorkerProc) exited() bool {
	select {
	case <-p.done:
		return true
	default:
		return false
	}
}

func (p *senseVoiceWorkerProc) stop() {
	if p == nil {
		return
	}
	if p.stdin != nil {
		_, _ = io.WriteString(p.stdin, "__exit__\n")
		_ = p.stdin.Close()
	}
	if p.cmd != nil && p.cmd.Process != nil {
		select {
		case <-p.done:
		case <-time.After(400 * time.Millisecond):
			_ = p.cmd.Process.Kill()
			select {
			case <-p.done:
			case <-time.After(400 * time.Millisecond):
			}
		}
	}
}

func readWorkerLine(ctx context.Context, r *bufio.Reader, timeout time.Duration) (string, error) {
	type result struct {
		line string
		err  error
	}
	ch := make(chan result, 1)
	go func() {
		line, err := r.ReadString('\n')
		ch <- result{line: strings.TrimSpace(line), err: err}
	}()
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return "", ctx.Err()
	case <-timer.C:
		return "", errors.New("sensevoice worker timeout")
	case res := <-ch:
		return res.line, res.err
	}
}

func ensureSenseVoiceWorker(ctx context.Context, c Config) (*senseVoiceWorkerProc, error) {
	workerPath := strings.TrimSpace(c.SenseVoiceWorker)
	if workerPath == "" {
		return nil, errors.New("sensevoice worker not installed")
	}
	runtimeDir := filepath.Dir(c.SenseVoiceBinary)
	lang := senseVoiceLanguage(c.ASRLanguage)
	threads := senseVoiceWorkerThreads()
	key := strings.Join([]string{workerPath, c.SenseVoiceModel, c.SenseVoiceTokens, lang, strconv.Itoa(threads)}, "\x00")

	senseVoiceWorkerState.mu.Lock()
	defer senseVoiceWorkerState.mu.Unlock()
	if cur := senseVoiceWorkerState.proc; cur != nil {
		if cur.key == key && !cur.exited() {
			return cur, nil
		}
		cur.stop()
		senseVoiceWorkerState.proc = nil
	}
	args := []string{
		"--runtime=" + runtimeDir,
		"--tokens=" + c.SenseVoiceTokens,
		"--model=" + c.SenseVoiceModel,
		"--language=" + lang,
		"--threads=" + strconv.Itoa(threads),
		"--decoding=greedy_search",
	}
	cmd := exec.Command(workerPath, args...)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	stderr := &bytes.Buffer{}
	cmd.Stderr = stderr
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	proc := &senseVoiceWorkerProc{
		key:    key,
		cmd:    cmd,
		stdin:  stdin,
		stdout: bufio.NewReaderSize(stdout, 64*1024),
		stderr: stderr,
		done:   make(chan struct{}),
	}
	go func() {
		_ = cmd.Wait()
		close(proc.done)
	}()
	startCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	line, err := readWorkerLine(startCtx, proc.stdout, 20*time.Second)
	if err != nil || !strings.Contains(line, `"ready":true`) {
		proc.stop()
		msg := strings.TrimSpace(stderr.String())
		if len(msg) > 200 {
			msg = msg[len(msg)-200:]
		}
		if err != nil {
			return nil, fmt.Errorf("sensevoice worker start: %v %s", err, msg)
		}
		return nil, fmt.Errorf("sensevoice worker not ready: %s %s", line, msg)
	}
	senseVoiceWorkerState.proc = proc
	return proc, nil
}

func transcribeWithSenseVoiceWorker(ctx context.Context, c Config, wavPath string) (string, error) {
	proc, err := ensureSenseVoiceWorker(ctx, c)
	if err != nil {
		return "", err
	}
	senseVoiceWorkerState.mu.Lock()
	defer senseVoiceWorkerState.mu.Unlock()
	if senseVoiceWorkerState.proc != proc {
		return "", errors.New("sensevoice worker replaced")
	}
	if _, err := io.WriteString(proc.stdin, wavPath+"\n"); err != nil {
		proc.stop()
		senseVoiceWorkerState.proc = nil
		return "", err
	}
	readCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	line, err := readWorkerLine(readCtx, proc.stdout, 30*time.Second)
	if err != nil {
		proc.stop()
		senseVoiceWorkerState.proc = nil
		return "", err
	}
	var resp struct {
		OK    bool   `json:"ok"`
		Text  string `json:"text"`
		Error string `json:"error"`
	}
	if err := json.Unmarshal([]byte(line), &resp); err != nil {
		return "", fmt.Errorf("invalid sensevoice worker response: %s", line)
	}
	if !resp.OK {
		return "", errors.New(resp.Error)
	}
	return cleanSenseVoiceText(resp.Text), nil
}

// WarmSenseVoice starts the persistent worker early so the first meeting
// chunk does not pay the model-load cost.
func WarmSenseVoice(ctx context.Context, c Config) {
	if c.ASRProvider != "sensevoice" || strings.TrimSpace(c.SenseVoiceWorker) == "" {
		return
	}
	_, _ = ensureSenseVoiceWorker(ctx, c)
}
