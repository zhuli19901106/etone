package api

import (
	"bytes"
	"encoding/binary"
	"math"
	"math/rand"
	"os"
	"path/filepath"
	"testing"
)

func writeTestWav(t *testing.T, samples []float64, sampleRate int) string {
	t.Helper()
	var buf bytes.Buffer
	pcmBytes := len(samples) * 2
	buf.WriteString("RIFF")
	_ = binary.Write(&buf, binary.LittleEndian, uint32(36+pcmBytes))
	buf.WriteString("WAVE")
	buf.WriteString("fmt ")
	_ = binary.Write(&buf, binary.LittleEndian, uint32(16))
	_ = binary.Write(&buf, binary.LittleEndian, uint16(1))
	_ = binary.Write(&buf, binary.LittleEndian, uint16(1))
	_ = binary.Write(&buf, binary.LittleEndian, uint32(sampleRate))
	_ = binary.Write(&buf, binary.LittleEndian, uint32(sampleRate*2))
	_ = binary.Write(&buf, binary.LittleEndian, uint16(2))
	_ = binary.Write(&buf, binary.LittleEndian, uint16(16))
	buf.WriteString("data")
	_ = binary.Write(&buf, binary.LittleEndian, uint32(pcmBytes))
	for _, s := range samples {
		if s > 1 {
			s = 1
		}
		if s < -1 {
			s = -1
		}
		_ = binary.Write(&buf, binary.LittleEndian, int16(s*32767))
	}
	p := filepath.Join(t.TempDir(), "test.wav")
	if err := os.WriteFile(p, buf.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestWavHasSpeechSynthetic(t *testing.T) {
	const sr = 16000
	// Speech-like syllable bursts: harmonic-ish signal with pauses between syllables.
	speech := make([]float64, sr*4)
	for i := range speech {
		tSec := float64(i) / sr
		on := (tSec*3.2)-math.Floor(tSec*3.2) < 0.55
		if !on {
			speech[i] = (rand.Float64() - 0.5) * 0.004
			continue
		}
		env := 0.15 + 0.55*math.Abs(math.Sin(2*math.Pi*2.5*tSec))
		x := 0.55*math.Sin(2*math.Pi*180*tSec) + 0.3*math.Sin(2*math.Pi*720*tSec) + 0.15*math.Sin(2*math.Pi*1620*tSec)
		speech[i] = env * x * 0.4
	}
	if ok, checked := wavHasSpeech(writeTestWav(t, speech, sr)); !checked || !ok {
		t.Fatalf("speech-like signal rejected: ok=%v checked=%v", ok, checked)
	}

	quietSpeech := make([]float64, len(speech))
	for i, v := range speech {
		quietSpeech[i] = v * 0.03
	}
	if ok, checked := wavHasSpeech(writeTestWav(t, quietSpeech, sr)); !checked || !ok {
		t.Fatalf("quiet speech-like signal rejected: ok=%v checked=%v", ok, checked)
	}

	silence := make([]float64, sr*3)
	if ok, checked := wavHasSpeech(writeTestWav(t, silence, sr)); !checked || ok {
		t.Fatalf("silence not rejected: ok=%v checked=%v", ok, checked)
	}

	noise := make([]float64, sr*4)
	for i := range noise {
		noise[i] = (rand.Float64() - 0.5) * 0.16 // steady -36 dBFS white noise
	}
	if ok, checked := wavHasSpeech(writeTestWav(t, noise, sr)); !checked || ok {
		t.Fatalf("stationary noise not rejected: ok=%v checked=%v", ok, checked)
	}

	hum := make([]float64, sr*4)
	for i := range hum {
		tSec := float64(i) / sr
		hum[i] = 0.08*math.Sin(2*math.Pi*100*tSec) + (rand.Float64()-0.5)*0.01
	}
	if ok, checked := wavHasSpeech(writeTestWav(t, hum, sr)); !checked || ok {
		t.Fatalf("stationary hum not rejected: ok=%v checked=%v", ok, checked)
	}

	clicks := make([]float64, sr*4)
	for i := range clicks {
		tSec := float64(i) / sr
		phrase := math.Mod(tSec, 1.2)
		if phrase < 0.14 {
			clicks[i] = (rand.Float64() - 0.5) * 0.5 // keyboard-like high-frequency bursts
		} else {
			clicks[i] = (rand.Float64() - 0.5) * 0.01
		}
	}
	if ok, checked := wavHasSpeech(writeTestWav(t, clicks, sr)); !checked || ok {
		t.Fatalf("short high-ZCR bursts not rejected: ok=%v checked=%v", ok, checked)
	}

	if ok, checked := wavHasSpeech(filepath.Join(t.TempDir(), "missing.wav")); ok || checked {
		t.Fatalf("missing file should be uncheckable: ok=%v checked=%v", ok, checked)
	}
}
