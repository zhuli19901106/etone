/**
 * Adaptive energy + zero-crossing voice activity detection for 16-bit style
 * PCM float samples. Mirrors the server-side VAD in server/internal/api/vad.go.
 *
 * Rejects silence, stationary ambient noise (fans / AC / steady hiss), and
 * short high-frequency bursts (keyboard / clicks), while keeping sustained
 * speech even with pauses inside the chunk.
 */
export function detectVoiceActivity(samples: Float32Array, sampleRate: number): boolean {
  if (!samples.length || sampleRate < 8000) return false
  const frameLen = Math.max(20, Math.floor(sampleRate * 0.02))
  const frameCount = Math.floor(samples.length / frameLen)
  if (frameCount < 5) return false
  const frameRms = new Float64Array(frameCount)
  const frameZcr = new Float64Array(frameCount)
  let peak = 0
  let totalEnergy = 0
  let totalValues = 0
  for (let f = 0; f < frameCount; f++) {
    const base = f * frameLen
    let sumSq = 0
    let zc = 0
    let prev = 0
    for (let i = 0; i < frameLen; i++) {
      const v = samples[base + i]
      const av = v < 0 ? -v : v
      if (av > peak) peak = av
      sumSq += v * v
      totalEnergy += v * v
      totalValues++
      if (i > 0 && (v >= 0) !== (prev >= 0)) zc++
      prev = v
    }
    frameRms[f] = Math.sqrt(sumSq / frameLen)
    frameZcr[f] = zc / frameLen
  }
  if (!totalValues) return false
  const overallRms = Math.sqrt(totalEnergy / totalValues)
  if (peak < 0.006 || overallRms < 0.0015) return false

  const sorted = Array.from(frameRms).sort((a, b) => a - b)
  const q = (p: number) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)))] || 0
  const p20 = q(0.2)
  const p90 = q(0.9)
  // Basically flat energy envelope = stationary background noise, not speech.
  if (p20 > 0.0005 && p90 < p20 * 1.9) return false
  const threshold = Math.max(0.0025, p20 * 1.8)
  if (p90 < threshold) return false

  let speechFrames = 0
  let longestRun = 0
  let run = 0
  let zcrSum = 0
  for (let i = 0; i < frameCount; i++) {
    if (frameRms[i] >= threshold) {
      speechFrames++
      run++
      if (run > longestRun) longestRun = run
      zcrSum += frameZcr[i]
    } else {
      run = 0
    }
  }
  if (speechFrames < 6 || longestRun < 3) return false
  const activeZcr = zcrSum / speechFrames
  if (activeZcr > 0.38 || activeZcr < 0.012) return false
  return true
}
