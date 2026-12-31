package api

import (
	"encoding/binary"
	"math"
	"os"
	"sort"
)

// wavHasSpeech runs a lightweight adaptive energy + zero-crossing VAD over a
// PCM16 WAV chunk. It returns (hasSpeech, checked); checked=false means the
// file is not a WAV we can analyze (e.g. an externally supplied webm/ogg).
//
// It rejects:
//   - silence / very quiet recordings
//   - stationary background noise (fans, AC hum, steady hiss)
//   - short bursts / clicks (keyboard, claps) via sustained duration + ZCR
//
// Real speech has syllabic energy modulation (p90/p20 ratio) and sustained
// voiced frames, so it passes even with pauses inside a 5s chunk.
func wavHasSpeech(path string) (bool, bool) {
	data, err := os.ReadFile(path)
	if err != nil || len(data) < 44 {
		return false, false
	}
	if string(data[0:4]) != "RIFF" || string(data[8:12]) != "WAVE" {
		return false, false
	}
	var (
		audioFormat uint16
		channels    int
		sampleRate  int
		bits        int
		pcm         []byte
	)
	offset := 12
	for offset+8 <= len(data) {
		id := string(data[offset : offset+4])
		size := int(binary.LittleEndian.Uint32(data[offset+4 : offset+8]))
		start := offset + 8
		if size < 0 || start > len(data) {
			break
		}
		end := start + size
		if end > len(data) {
			end = len(data)
		}
		switch id {
		case "fmt ":
			if end-start >= 16 {
				audioFormat = binary.LittleEndian.Uint16(data[start : start+2])
				channels = int(binary.LittleEndian.Uint16(data[start+2 : start+4]))
				sampleRate = int(binary.LittleEndian.Uint32(data[start+4 : start+8]))
				bits = int(binary.LittleEndian.Uint16(data[start+14 : start+16]))
			}
		case "data":
			pcm = data[start:end]
		}
		if pcm != nil && sampleRate > 0 {
			break
		}
		if size <= 0 {
			break
		}
		offset = end + size%2
	}
	// Only analyze standard PCM16, which is what our browser recorder uploads.
	if audioFormat != 1 || channels <= 0 || channels > 8 || sampleRate < 8000 || bits != 16 || len(pcm) < 2*channels {
		return false, false
	}
	totalSamples := len(pcm) / (2 * channels)
	durationSec := float64(totalSamples) / float64(sampleRate)
	if durationSec < 0.2 {
		return false, false
	}
	frameLen := int(float64(sampleRate) * 0.02) // 20 ms per frame (per channel)
	if frameLen < 20 {
		return false, false
	}
	frameCount := totalSamples / frameLen
	if frameCount < 5 {
		return false, false
	}
	frameRms := make([]float64, 0, frameCount)
	frameZcr := make([]float64, 0, frameCount)
	var peak float64
	var totalEnergy float64
	var totalValues int
	for f := 0; f < frameCount; f++ {
		var sumSq float64
		zc := 0
		prev := 0.0
		first := true
		base := f * frameLen
		for i := 0; i < frameLen; i++ {
			sampleIndex := base + i
			for ch := 0; ch < channels; ch++ {
				off := (sampleIndex*channels + ch) * 2
				v := float64(int16(binary.LittleEndian.Uint16(pcm[off:off+2]))) / 32768.0
				av := math.Abs(v)
				if av > peak {
					peak = av
				}
				sumSq += v * v
				totalEnergy += v * v
				totalValues++
				if ch == 0 {
					if !first && ((v >= 0) != (prev >= 0)) {
						zc++
					}
					prev = v
					first = false
				}
			}
		}
		frameRms = append(frameRms, math.Sqrt(sumSq/float64(frameLen*channels)))
		frameZcr = append(frameZcr, float64(zc)/float64(frameLen))
	}
	if totalValues == 0 {
		return false, false
	}
	overallRms := math.Sqrt(totalEnergy / float64(totalValues))
	if peak < 0.006 || overallRms < 0.002 {
		return false, true
	}
	sorted := append([]float64(nil), frameRms...)
	sort.Float64s(sorted)
	q := func(p float64) float64 {
		idx := int(float64(len(sorted)-1) * p)
		if idx < 0 {
			idx = 0
		}
		if idx >= len(sorted) {
			idx = len(sorted) - 1
		}
		return sorted[idx]
	}
	p20, p90 := q(0.20), q(0.90)
	// Stationary noise has nearly constant frame energy; speech modulates.
	if p20 > 0.0005 && p90 < p20*1.9 {
		return false, true
	}
	threshold := math.Max(0.0025, p20*1.8)
	if p90 < threshold {
		return false, true
	}
	speechFrames := 0
	longestRun := 0
	run := 0
	var zcrSum float64
	for i, rms := range frameRms {
		if rms >= threshold {
			speechFrames++
			run++
			if run > longestRun {
				longestRun = run
			}
			zcrSum += frameZcr[i]
		} else {
			run = 0
		}
	}
	// At least 120ms of active speech, with one continuous 60ms+ voiced run.
	if speechFrames < 6 || longestRun < 3 {
		return false, true
	}
	activeZcr := zcrSum / float64(speechFrames)
	// White-noise bursts / keyboard clicks have very high ZCR; electrical hum
	// and deep rumble have almost none.
	if activeZcr > 0.38 || activeZcr < 0.012 {
		return false, true
	}
	return true, true
}
