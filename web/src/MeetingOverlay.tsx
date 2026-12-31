import { describeMediaError, friendlyError } from './errors'
import { useEffect, useRef, useState } from 'react'
import { api } from './api'
import { realtime } from './realtime'
import {
  getPreferredCameraId,
  getPreferredMicId,
  isVirtualDeviceEnabled,
  setPreferredCameraId,
  setPreferredMicId,
} from './storage'
import { ContextMenu, type ContextMenuItem } from './ContextMenu'
import type { Meeting, MeetingMinutes, MeetingSegment, OrgMember, User, WSEvent } from './types'
import { Avatar } from './components/Avatar'
import { IconUserPlus } from './components/Icons'
import { MemberPickerModal } from './MemberPickerModal'
import { RichText } from './richtext'

interface Props {
  meeting: Meeting
  me: User
  alreadyJoined: boolean
  orgMembers: OrgMember[]
  notify: (msg: string) => void
  onClose: () => void
  onOpenProfile?: (userId: string) => void
}

interface SignalData {
  type: 'offer' | 'answer' | 'candidate' | 'media' | 'renegotiate'
  sdp?: RTCSessionDescriptionInit
  candidate?: RTCIceCandidateInit
  video?: boolean
  audio?: boolean
}

interface PcmRecorder {
  stop: () => void
}

function downsampleTo16k(buffer: Float32Array, fromRate: number): Float32Array {
  if (fromRate === 16000) return buffer
  const ratio = fromRate / 16000
  const len = Math.max(1, Math.floor(buffer.length / ratio))
  const out = new Float32Array(len)
  if (ratio > 1) {
    // Box-filter averaging acts as a simple anti-alias low-pass filter so
    // high-frequency speech content does not fold back and sound muffled.
    const win = Math.max(1, Math.floor(ratio))
    for (let i = 0; i < len; i++) {
      const start = Math.floor(i * ratio)
      let sum = 0
      let count = 0
      for (let j = 0; j < win && start + j < buffer.length; j++) {
        sum += buffer[start + j]
        count++
      }
      out[i] = count > 0 ? sum / count : 0
    }
  } else {
    for (let i = 0; i < len; i++) {
      const pos = i * ratio
      const i0 = Math.floor(pos)
      const i1 = Math.min(buffer.length - 1, i0 + 1)
      const frac = pos - i0
      out[i] = buffer[i0] * (1 - frac) + buffer[i1] * frac
    }
  }
  return out
}

function buildAudioConstraints(deviceId?: string): MediaTrackConstraints {
  // Keep browser AGC/noise suppression/echo cancellation on: they normalize
  // quiet laptop mics and remove background noise, which dramatically improves
  // Whisper accuracy compared with raw low-level microphone input.
  const c: MediaTrackConstraints = {
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
    channelCount: 1,
  }
  if (deviceId) c.deviceId = { ideal: deviceId }
  return c
}

function buildVideoConstraints(deviceId?: string): MediaTrackConstraints {
  const c: MediaTrackConstraints = { width: { ideal: 1280 }, height: { ideal: 720 } }
  if (deviceId) c.deviceId = { ideal: deviceId }
  return c
}

function encodeWav16k(samples: Float32Array): Blob {
  const sampleRate = 16000
  const buf = new ArrayBuffer(44 + samples.length * 2)
  const view = new DataView(buf)
  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i))
  }
  writeStr(0, 'RIFF')
  view.setUint32(4, 36 + samples.length * 2, true)
  writeStr(8, 'WAVE')
  writeStr(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  writeStr(36, 'data')
  view.setUint32(40, samples.length * 2, true)
  let off = 44
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]))
    view.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true)
    off += 2
  }
  return new Blob([buf], { type: 'audio/wav' })
}

// Capture microphone PCM with VAD endpointing: keep recording while the
// speaker talks, then emit one complete utterance after a short pause. This
// avoids chopping sentences into fixed tiny fragments and reduces ASR calls.
function startPcmChunkRecorder(
  stream: MediaStream,
  onChunk: (blob: Blob, startedAt: string, endedAt: string) => void,
  maxSegmentMs = 12000,
): PcmRecorder | null {
  if (!stream.getAudioTracks().some((t) => t.readyState === 'live')) return null
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  if (!AudioCtx) return null
  let ctx: AudioContext
  try {
    // Ask the browser to capture at 16 kHz directly (high-quality internal
    // resampler) instead of our own naive downsampling.
    ctx = new AudioCtx({ sampleRate: 16000 })
  } catch {
    try {
      ctx = new AudioCtx()
    } catch {
      return null
    }
  }
  if (ctx.state === 'suspended') ctx.resume().catch(() => {})
  const sampleRate = ctx.sampleRate
  const maxSamples = Math.max(2, maxSegmentMs) * (sampleRate / 1000)
  const silenceFlushMs = 800
  const minVoiceRunMs = 128
  const preRollMs = 1000

  let speechActive = false
  let utteranceChunks: Float32Array[] = []
  let utteranceSamples = 0
  let utteranceStartMs = 0
  let silenceMs = 0
  let voiceRunMs = 0
  let preRoll: Float32Array[] = []
  let preRollSamples = 0
  let noiseFloor = 0.0012

  const frameStats = (buf: Float32Array) => {
    let sumSq = 0
    let peak = 0
    let zc = 0
    let prev = 0
    for (let i = 0; i < buf.length; i++) {
      const v = buf[i]
      const av = v < 0 ? -v : v
      if (av > peak) peak = av
      sumSq += v * v
      if (i > 0 && (v >= 0) !== (prev >= 0)) zc++
      prev = v
    }
    return { rms: buf.length ? Math.sqrt(sumSq / buf.length) : 0, peak, zcr: buf.length ? zc / buf.length : 0 }
  }

  const pushPreRoll = (buf: Float32Array) => {
    preRoll.push(buf)
    preRollSamples += buf.length
    const maxPreRoll = Math.floor(sampleRate * (preRollMs / 1000))
    while (preRollSamples > maxPreRoll && preRoll.length > 1) {
      const dropped = preRoll.shift()
      if (dropped) preRollSamples -= dropped.length
    }
  }

  const resetUtterance = () => {
    speechActive = false
    utteranceChunks = []
    utteranceSamples = 0
    silenceMs = 0
    voiceRunMs = 0
    preRoll = []
    preRollSamples = 0
  }

  const emitUtterance = (endAt: number) => {
    if (!speechActive || utteranceSamples === 0) {
      resetUtterance()
      return
    }
    const raw = new Float32Array(utteranceSamples)
    let off = 0
    for (const c of utteranceChunks) {
      raw.set(c, off)
      off += c.length
    }
    const down = sampleRate === 16000 ? raw : downsampleTo16k(raw, sampleRate)
    const startAt = utteranceStartMs || endAt - (down.length / 16000) * 1000
    resetUtterance()
    let peak = 0
    for (let i = 0; i < down.length; i++) {
      const av = down[i] < 0 ? -down[i] : down[i]
      if (av > peak) peak = av
    }
    if (peak < 0.0005) return
    // Loudness normalization: lift quiet microphones up to 40x toward a 0.9
    // peak level so whisper/soft speech is still recognized clearly. The VAD
    // endpointing above already rejected silence/steady noise; server VAD also
    // validates the uploaded utterance.
    const gain = Math.max(1, Math.min(40, 0.9 / peak))
    if (Math.abs(gain - 1) >= 0.02) {
      for (let i = 0; i < down.length; i++) {
        const v = down[i] * gain
        down[i] = v > 0.98 ? 0.98 : v < -0.98 ? -0.98 : v
      }
    }
    onChunk(encodeWav16k(down), new Date(startAt).toISOString(), new Date(endAt).toISOString())
  }

  try {
    const source = ctx.createMediaStreamSource(stream)
    const processor = ctx.createScriptProcessor(1024, 1, 1)
    const gain = ctx.createGain()
    gain.gain.value = 0
    processor.onaudioprocess = (e) => {
      const input = e.inputBuffer.getChannelData(0)
      const copy = new Float32Array(input.length)
      copy.set(input)
      const frameMs = (copy.length / sampleRate) * 1000
      const stats = frameStats(copy)
      const entryThreshold = Math.max(0.003, noiseFloor * 1.8)
      const silenceThreshold = Math.max(0.0018, noiseFloor * 1.2)
      const zcrOk = stats.zcr >= 0.01 && stats.zcr <= 0.42
      const now = Date.now()

      if (!speechActive) {
        pushPreRoll(copy)
        const voice = stats.rms >= entryThreshold && zcrOk
        if (voice) {
          voiceRunMs += frameMs
          if (voiceRunMs >= minVoiceRunMs) {
            speechActive = true
            utteranceChunks = preRoll.slice()
            utteranceSamples = preRollSamples
            utteranceStartMs = now - (utteranceSamples / sampleRate) * 1000
            silenceMs = 0
            preRoll = []
            preRollSamples = 0
          }
        } else {
          voiceRunMs = 0
          if (stats.rms < entryThreshold * 0.6) {
            noiseFloor = Math.max(0.0004, noiseFloor * 0.96 + Math.min(stats.rms, 0.02) * 0.04)
          }
        }
        return
      }

      utteranceChunks.push(copy)
      utteranceSamples += copy.length
      const speakingNow = stats.rms >= silenceThreshold && (stats.zcr <= 0.45 || stats.peak > 0.06)
      if (speakingNow) silenceMs = 0
      else silenceMs += frameMs

      if (silenceMs >= silenceFlushMs) {
        emitUtterance(now)
        return
      }
      if (utteranceSamples >= maxSamples) {
        emitUtterance(now)
      }
    }
    source.connect(processor)
    processor.connect(gain)
    gain.connect(ctx.destination)
    return {
      stop: () => {
        try {
          processor.onaudioprocess = null
          source.disconnect()
          processor.disconnect()
          gain.disconnect()
        } catch {
          // ignore
        }
        try {
          emitUtterance(Date.now())
        } catch {
          // ignore
        }
        try {
          void ctx.close()
        } catch {
          // ignore
        }
      },
    }
  } catch {
    try {
      void ctx.close()
    } catch {
      // ignore
    }
    return null
  }
}

function getMediaWithTimeout(constraints: MediaStreamConstraints, ms: number): Promise<MediaStream> {
  return new Promise((resolve, reject) => {
    let settled = false
    const timer = window.setTimeout(() => {
      if (!settled) {
        settled = true
        reject(new Error('media timeout'))
      }
    }, ms)
    try {
      navigator.mediaDevices.getUserMedia(constraints).then(
        (stream) => {
          if (settled) {
            stream.getTracks().forEach((t) => t.stop())
            return
          }
          settled = true
          window.clearTimeout(timer)
          resolve(stream)
        },
        (err) => {
          if (settled) return
          settled = true
          window.clearTimeout(timer)
          reject(err)
        },
      )
    } catch (err) {
      settled = true
      window.clearTimeout(timer)
      reject(err)
    }
  })
}

const fakeTimers = new Map<MediaStream, number>()

function stopMediaStream(stream: MediaStream | null) {
  if (!stream) return
  const timer = fakeTimers.get(stream)
  if (timer) {
    window.clearInterval(timer)
    fakeTimers.delete(stream)
  }
  stream.getTracks().forEach((t) => t.stop())
}

// Debug-only synthetic media so meetings can be tested on a machine without a
// camera/microphone (enabled explicitly in Settings).
function createFakeStream(withVideo: boolean, label: string, withAudio = true): MediaStream {
  const tracks: MediaStreamTrack[] = []
  try {
    if (!withAudio) throw new Error('no audio')
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (AudioCtx) {
      const ctx = new AudioCtx()
      if (ctx.state === 'suspended') ctx.resume().catch(() => {})
      const osc = ctx.createOscillator()
      osc.frequency.value = 330
      const gain = ctx.createGain()
      gain.gain.value = 0.002
      const dest = ctx.createMediaStreamDestination()
      osc.connect(gain)
      gain.connect(dest)
      osc.start()
      const audioTrack = dest.stream.getAudioTracks()[0]
      if (audioTrack) tracks.push(audioTrack)
    }
  } catch {
    // ignore audio failure
  }
  let timer: number | undefined
  if (withVideo) {
    const canvas = document.createElement('canvas')
    canvas.width = 640
    canvas.height = 360
    const g2d = canvas.getContext('2d')
    let tick = 0
    const draw = () => {
      if (!g2d) return
      const grad = g2d.createLinearGradient(0, 0, 640, 360)
      grad.addColorStop(0, '#1d4ed8')
      grad.addColorStop(1, '#60a5fa')
      g2d.fillStyle = grad
      g2d.fillRect(0, 0, 640, 360)
      g2d.fillStyle = 'rgba(255,255,255,0.92)'
      g2d.textAlign = 'center'
      g2d.font = 'bold 46px sans-serif'
      g2d.fillText(label, 320, 160)
      g2d.font = '24px sans-serif'
      g2d.fillText('调试虚拟摄像头', 320, 210)
      g2d.beginPath()
      g2d.arc(320, 275, 14 + (tick % 40) * 0.6, 0, Math.PI * 2)
      g2d.fillStyle = 'rgba(255,255,255,0.65)'
      g2d.fill()
      tick++
    }
    draw()
    try {
      const captured = canvas.captureStream(12)
      const videoTrack = captured.getVideoTracks()[0]
      if (videoTrack) tracks.push(videoTrack)
      timer = window.setInterval(draw, 100)
    } catch {
      // capture unsupported
    }
  }
  const stream = new MediaStream(tracks)
  if (timer) {
    fakeTimers.set(stream, timer)
    const vt = stream.getVideoTracks()[0]
    if (vt) {
      vt.onended = () => {
        const t = fakeTimers.get(stream)
        if (t) window.clearInterval(t)
        fakeTimers.delete(stream)
      }
    }
  }
  return stream
}

function displayTitle(title?: string) {
  if (!title || title === '语音会议' || title === '视频会议') return '会议'
  return title
}

export function MeetingOverlay({ meeting, me, alreadyJoined, orgMembers, notify, onClose, onOpenProfile }: Props) {
  const [participants, setParticipants] = useState<User[]>(meeting.participants)
  const [localStream, setLocalStream] = useState<MediaStream | null>(null)
  const [remoteStreams, setRemoteStreams] = useState<Record<string, MediaStream>>({})
  const [remoteMedia, setRemoteMedia] = useState<Record<string, { audio: boolean; video: boolean }>>({})
  const [status, setStatus] = useState<'connecting' | 'joined' | 'ended'>('connecting')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [micOn, setMicOn] = useState(true)
  const [camOn, setCamOn] = useState(meeting.media === 'video')
  const [camBusy, setCamBusy] = useState(false)
  const [ending, setEnding] = useState(false)
  const [micBars, setMicBars] = useState(0)
  const [showInvite, setShowInvite] = useState(false)
  const [showDevices, setShowDevices] = useState(false)
  const [micDevices, setMicDevices] = useState<MediaDeviceInfo[]>([])
  const [camDevices, setCamDevices] = useState<MediaDeviceInfo[]>([])
  const [prefMic, setPrefMic] = useState(() => getPreferredMicId())
  const [prefCam, setPrefCam] = useState(() => getPreferredCameraId())
  const [deviceSwitching, setDeviceSwitching] = useState(false)
  const [deviceNotice, setDeviceNotice] = useState('')
  const [aiStatus, setAiStatus] = useState({ asr_ready: false, llm_ready: false })
  const [aiLoaded, setAiLoaded] = useState(false)
  const [minutes, setMinutes] = useState<MeetingMinutes>({
    meeting_id: meeting.id,
    status: 'none',
    summary: '',
    error: '',
    model: '',
    segments: [],
  })
  const [autoCloseLeft, setAutoCloseLeft] = useState<number | null>(null)
  const [uploadingTranscript, setUploadingTranscript] = useState(false)

  const localStreamRef = useRef<MediaStream | null>(null)
  const pcsRef = useRef<Map<string, RTCPeerConnection>>(new Map())
  const videoSendersRef = useRef<Map<string, RTCRtpSender>>(new Map())
  const audioSendersRef = useRef<Map<string, RTCRtpSender>>(new Map())
  const pendingRef = useRef<Map<string, RTCIceCandidateInit[]>>(new Map())
  const iceRef = useRef<RTCIceServer[]>([])
  const closedRef = useRef(false)
  const endedRef = useRef(false)
  const micOnRef = useRef(true)
  const camOnRef = useRef(meeting.media === 'video')
  const participantsRef = useRef<User[]>(meeting.participants)
  const sendMediaRef = useRef<() => void>(() => {})
  const renegotiateRef = useRef<(peerId: string) => void>(() => {})
  const applyDeviceRef = useRef<(kind: string, deviceId: string) => Promise<void>>(async () => {})
  const stopUploadRef = useRef<() => Promise<void>>(() => Promise.resolve())
  const pcmRecorderRef = useRef<PcmRecorder | null>(null)
  const aiConfigRef = useRef({ asr_ready: false, llm_ready: false, chunk_seconds: 6, upload_concurrency: 2 })
  const displayLevelRef = useRef(0)
  const micBarsRef = useRef(0)
  const lastAsrErrorRef = useRef('')

  useEffect(() => {
    participantsRef.current = participants
  }, [participants])

  // 5-bar green mic level indicator (smoothed, placed left of the mic button).
  useEffect(() => {
    if (!localStream) {
      displayLevelRef.current = 0
      micBarsRef.current = 0
      setMicBars(0)
      return
    }
    let audioCtx: AudioContext | null = null
    let source: MediaStreamAudioSourceNode | null = null
    let raf = 0
    try {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
      if (AudioCtx) {
        audioCtx = new AudioCtx()
        if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {})
        source = audioCtx.createMediaStreamSource(localStream)
        const analyser = audioCtx.createAnalyser()
        analyser.fftSize = 512
        analyser.smoothingTimeConstant = 0.55
        source.connect(analyser)
        const buf = new Float32Array(analyser.fftSize)
        const loop = () => {
          if (!micOnRef.current) {
            displayLevelRef.current = 0
            if (micBarsRef.current !== 0) {
              micBarsRef.current = 0
              setMicBars(0)
            }
          } else {
            analyser.getFloatTimeDomainData(buf)
            let sum = 0
            for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i]
            const rms = Math.sqrt(sum / buf.length)
            const raw = Math.min(100, rms * 450)
            const target = raw <= 0.5 ? 0 : Math.min(5, raw / 16)
            const prev = displayLevelRef.current
            // fast attack, slower decay so the 5 bars don't flicker
            displayLevelRef.current = target > prev ? prev * 0.35 + target * 0.65 : prev * 0.82 + target * 0.18
            const display = displayLevelRef.current
            const bars = display < 0.08 ? 0 : Math.min(5, Math.ceil(display))
            if (bars !== micBarsRef.current) {
              micBarsRef.current = bars
              setMicBars(bars)
            }
          }
          raf = requestAnimationFrame(loop)
        }
        loop()
      }
    } catch {
      // ignore meter failure
    }
    return () => {
      cancelAnimationFrame(raf)
      try {
        source?.disconnect()
      } catch {
        // ignore
      }
      audioCtx?.close().catch(() => {})
    }
  }, [localStream])

  // Existing minutes (segments / summary) whenever the overlay opens.
  useEffect(() => {
    let alive = true
    api
      .getMeetingMinutes(meeting.id)
      .then((m) => {
        if (alive && m) setMinutes(m)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [meeting.id])

  // While the meeting is ended, poll minutes until ASR/LLM produce a final state.
  useEffect(() => {
    if (status !== 'ended' || !aiLoaded) return
    const finalStates = ['ready', 'failed', 'empty', 'no_llm']
    if (finalStates.includes(minutes.status)) return
    if (!aiStatus.asr_ready && !aiStatus.llm_ready) return
    let alive = true
    const load = () => {
      api
        .getMeetingMinutes(meeting.id)
        .then((m) => {
          if (alive && m) setMinutes(m)
        })
        .catch(() => {})
    }
    load()
    const timer = window.setInterval(load, 2200)
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [status, aiLoaded, aiStatus.asr_ready, aiStatus.llm_ready, minutes.status, meeting.id])

  useEffect(() => {
    let disposed = false
    let ready = false
    let asrReady = false
    const pendingEvents: WSEvent[] = []
    const negotiated = new Set<string>()
    let maxConcurrentUploads = 2
    let currentChunkSeconds = 6

    type AudioJob = { blob: Blob; startedAt: string; endedAt: string }
    const audioQueue: AudioJob[] = []
    let activeUploads = 0
    const uploadIdleWaiters: (() => void)[] = []

    function resolveUploadIdleIfNeeded() {
      if (audioQueue.length === 0 && activeUploads === 0) {
        setUploadingTranscript(false)
        while (uploadIdleWaiters.length > 0) uploadIdleWaiters.shift()!()
      }
    }

    function pumpUploads() {
      while (activeUploads < maxConcurrentUploads && audioQueue.length > 0) {
        const job = audioQueue.shift()!
        activeUploads++
        api
          .uploadMeetingAudio(meeting.id, job.blob, job.startedAt, job.endedAt)
          .catch((err) => {
            console.warn('upload meeting audio failed', err)
            const msg = friendlyError(err, '语音识别暂时不可用，请检查 ASR 配置')
            if (lastAsrErrorRef.current !== msg) {
              lastAsrErrorRef.current = msg
              notify(msg)
            }
          })
          .finally(() => {
            activeUploads--
            pumpUploads()
            resolveUploadIdleIfNeeded()
          })
      }
    }

    function waitForUploads(): Promise<void> {
      if (audioQueue.length === 0 && activeUploads === 0) return Promise.resolve()
      return new Promise<void>((resolve) => uploadIdleWaiters.push(resolve))
    }

    function sendSignal(to: string, data: SignalData) {
      realtime.send({ type: 'rtc.signal', to_user_id: to, meeting_id: meeting.id, data })
    }

    function sendMediaState(targetId?: string) {
      const data: SignalData = { type: 'media', video: camOnRef.current, audio: micOnRef.current }
      if (targetId) {
        if (targetId !== me.id) sendSignal(targetId, data)
        return
      }
      for (const p of participantsRef.current) {
        if (p.id !== me.id) sendSignal(p.id, data)
      }
    }
    sendMediaRef.current = () => sendMediaState()

    function enqueueAudioChunk(blob: Blob, startedAt: string, endedAt: string) {
      setUploadingTranscript(true)
      audioQueue.push({ blob, startedAt, endedAt })
      pumpUploads()
    }

    function cleanupMedia() {
      pcsRef.current.forEach((pc) => {
        try {
          pc.onicecandidate = null
          pc.ontrack = null
          pc.close()
        } catch {
          // ignore
        }
      })
      pcsRef.current.clear()
      videoSendersRef.current.clear()
      audioSendersRef.current.clear()
      pendingRef.current.clear()
      stopMediaStream(localStreamRef.current)
      localStreamRef.current = null
      setLocalStream(null)
      setRemoteStreams({})
      setRemoteMedia({})
    }

    function removePeer(peerId: string) {
      const pc = pcsRef.current.get(peerId)
      if (pc) {
        try {
          pc.onicecandidate = null
          pc.ontrack = null
          pc.close()
        } catch {
          // ignore
        }
        pcsRef.current.delete(peerId)
      }
      videoSendersRef.current.delete(peerId)
      audioSendersRef.current.delete(peerId)
      pendingRef.current.delete(peerId)
      setRemoteStreams((prev) => {
        if (!(peerId in prev)) return prev
        const next = { ...prev }
        delete next[peerId]
        return next
      })
      setRemoteMedia((prev) => {
        if (!(peerId in prev)) return prev
        const next = { ...prev }
        delete next[peerId]
        return next
      })
    }

    function ensurePeer(peerId: string): RTCPeerConnection {
      let pc = pcsRef.current.get(peerId)
      if (pc) return pc
      pc = new RTCPeerConnection({ iceServers: iceRef.current })
      pcsRef.current.set(peerId, pc)
      const local = localStreamRef.current
      if (local) {
        local.getTracks().forEach((track) => {
          try {
            const sender = pc!.addTrack(track, local)
            if (track.kind === 'video') videoSendersRef.current.set(peerId, sender)
            else if (track.kind === 'audio') audioSendersRef.current.set(peerId, sender)
          } catch {
            // ignore
          }
        })
      }
      pc.onicecandidate = (e) => {
        if (e.candidate) sendSignal(peerId, { type: 'candidate', candidate: e.candidate.toJSON() })
      }
      pc.ontrack = (e) => {
        let stream = e.streams[0]
        if (!stream) {
          stream = new MediaStream()
          stream.addTrack(e.track)
        }
        const incoming = stream
        setRemoteStreams((prev) => {
          const existing = prev[peerId]
          if (!existing) return { ...prev, [peerId]: incoming }
          // Merge tracks from renegotiated streams (audio + newly added video)
          const tracks = [...existing.getTracks()]
          for (const t of incoming.getTracks()) {
            if (!tracks.some((x) => x.id === t.id)) tracks.push(t)
          }
          return { ...prev, [peerId]: tracks.length === existing.getTracks().length ? existing : new MediaStream(tracks) }
        })
      }
      return pc
    }

    async function flushCandidates(peerId: string) {
      const pc = pcsRef.current.get(peerId)
      const list = pendingRef.current.get(peerId)
      if (!pc || !list || !pc.remoteDescription) return
      pendingRef.current.delete(peerId)
      for (const c of list) {
        try {
          await pc.addIceCandidate(c)
        } catch {
          // ignore
        }
      }
    }

    async function negotiate(peerId: string) {
      if (closedRef.current || negotiated.has(peerId)) return
      negotiated.add(peerId)
      try {
        const pc = ensurePeer(peerId)
        const offer = await pc.createOffer()
        await pc.setLocalDescription(offer)
        sendSignal(peerId, { type: 'offer', sdp: pc.localDescription! })
      } catch (err) {
        negotiated.delete(peerId)
        console.warn('negotiate failed', err)
      }
    }

    async function negotiateAgain(peerId: string) {
      if (closedRef.current || endedRef.current) return
      try {
        const pc = ensurePeer(peerId)
        const offer = await pc.createOffer()
        await pc.setLocalDescription(offer)
        sendSignal(peerId, { type: 'offer', sdp: pc.localDescription! })
      } catch (err) {
        console.warn('renegotiate failed', err)
      }
    }
    renegotiateRef.current = (peerId: string) => {
      void negotiateAgain(peerId)
    }

    function requestRenegotiate(peerIds: string[]) {
      for (const peerId of peerIds) {
        if (me.id < peerId) renegotiateRef.current(peerId)
        else sendSignal(peerId, { type: 'renegotiate' })
      }
    }

    async function switchMicrophone(deviceId: string) {
      let newMedia: MediaStream
      if (isVirtualDeviceEnabled()) {
        newMedia = createFakeStream(false, me.display_name, true)
      } else {
        newMedia = await getMediaWithTimeout({ audio: buildAudioConstraints(deviceId) }, 6000)
      }
      const newTrack = newMedia.getAudioTracks()[0]
      if (!newTrack) throw new Error('未检测到可用麦克风')
      const lstream = localStreamRef.current
      if (!lstream) {
        newTrack.stop()
        throw new Error('麦克风尚未就绪，请重新加入会议')
      }
      const rec = pcmRecorderRef.current
      if (rec) {
        pcmRecorderRef.current = null
        try {
          rec.stop()
        } catch {
          // ignore
        }
      }
      lstream.getAudioTracks().forEach((t) => {
        try {
          t.stop()
        } catch {
          // ignore
        }
        try {
          lstream.removeTrack(t)
        } catch {
          // ignore
        }
      })
      newTrack.enabled = micOnRef.current
      lstream.addTrack(newTrack)
      const nextStream = new MediaStream(lstream.getTracks())
      localStreamRef.current = nextStream
      setLocalStream(nextStream)
      const needRenegotiate: string[] = []
      pcsRef.current.forEach((pc, peerId) => {
        const sender = audioSendersRef.current.get(peerId)
        if (sender) {
          sender.replaceTrack(newTrack).catch(() => {})
        } else {
          try {
            const s = pc.addTrack(newTrack, nextStream)
            audioSendersRef.current.set(peerId, s)
            needRenegotiate.push(peerId)
          } catch {
            // ignore
          }
        }
      })
      requestRenegotiate(needRenegotiate)
      if (asrReady) {
        pcmRecorderRef.current = startPcmChunkRecorder(nextStream, enqueueAudioChunk, currentChunkSeconds * 1000)
      }
      sendMediaState()
    }

    async function switchCameraDevice(deviceId: string) {
      if (!camOnRef.current) return // preference applies next time camera is opened
      let newMedia: MediaStream
      if (isVirtualDeviceEnabled()) {
        newMedia = createFakeStream(true, me.display_name, false)
      } else {
        newMedia = await getMediaWithTimeout({ video: buildVideoConstraints(deviceId) }, 6000)
      }
      const newTrack = newMedia.getVideoTracks()[0]
      if (!newTrack) throw new Error('未检测到可用摄像头')
      const lstream = localStreamRef.current
      if (!lstream) {
        newTrack.stop()
        throw new Error('摄像头尚未就绪，请重新加入会议')
      }
      lstream.getVideoTracks().forEach((t) => {
        try {
          t.stop()
        } catch {
          // ignore
        }
        try {
          lstream.removeTrack(t)
        } catch {
          // ignore
        }
      })
      lstream.addTrack(newTrack)
      const nextStream = new MediaStream(lstream.getTracks())
      localStreamRef.current = nextStream
      setLocalStream(nextStream)
      const needRenegotiate: string[] = []
      pcsRef.current.forEach((pc, peerId) => {
        const sender = videoSendersRef.current.get(peerId)
        if (sender) {
          sender.replaceTrack(newTrack).catch(() => {})
        } else {
          try {
            const s = pc.addTrack(newTrack, nextStream)
            videoSendersRef.current.set(peerId, s)
            needRenegotiate.push(peerId)
          } catch {
            // ignore
          }
        }
      })
      requestRenegotiate(needRenegotiate)
      sendMediaState()
    }

    applyDeviceRef.current = async (kind: string, deviceId: string) => {
      if (kind === 'audioinput') await switchMicrophone(deviceId)
      else if (kind === 'videoinput') await switchCameraDevice(deviceId)
    }

    async function handleSignal(from: string, data: SignalData) {
      if (closedRef.current || endedRef.current || !data || !data.type) return
      if (data.type === 'media') {
        setRemoteMedia((prev) => ({
          ...prev,
          [from]: { video: !!data.video, audio: data.audio !== false },
        }))
        return
      }
      if (data.type === 'renegotiate') {
        if (me.id < from) void negotiateAgain(from)
        return
      }
      try {
        const pc = ensurePeer(from)
        if (data.type === 'offer' && data.sdp) {
          await pc.setRemoteDescription(data.sdp)
          await flushCandidates(from)
          const answer = await pc.createAnswer()
          await pc.setLocalDescription(answer)
          sendSignal(from, { type: 'answer', sdp: pc.localDescription! })
        } else if (data.type === 'answer' && data.sdp) {
          await pc.setRemoteDescription(data.sdp)
          await flushCandidates(from)
        } else if (data.type === 'candidate' && data.candidate) {
          if (pc.remoteDescription) {
            await pc.addIceCandidate(data.candidate).catch(() => {})
          } else {
            const list = pendingRef.current.get(from) || []
            list.push(data.candidate)
            pendingRef.current.set(from, list)
          }
        }
      } catch (err) {
        console.warn('signal failed', err)
      }
    }

    async function stopRecordingUpload(): Promise<void> {
      const rec = pcmRecorderRef.current
      if (rec) {
        pcmRecorderRef.current = null
        try {
          rec.stop()
        } catch {
          // ignore
        }
      }
      await waitForUploads()
    }
    stopUploadRef.current = stopRecordingUpload

    function onEvent(ev: WSEvent) {
      if (!ready) {
        pendingEvents.push(ev)
        return
      }
      handleEvent(ev)
    }

    function handleEvent(ev: WSEvent) {
      if (ev.type === 'rtc.signal') {
        const d = ev.data
        if (!d || d.meeting_id !== meeting.id) return
        handleSignal(d.from_user_id, d.data as SignalData)
      } else if (ev.type === 'meeting.participant') {
        const d = ev.data
        if (!d || d.meeting_id !== meeting.id) return
        if (d.action === 'joined' && d.user) {
          const user = d.user as User
          if (user.id === me.id) return
          setParticipants((prev) => (prev.some((p) => p.id === user.id) ? prev : [...prev, user]))
          ensurePeer(user.id)
          if (me.id < user.id) negotiate(user.id)
          sendMediaState(user.id)
        } else if (d.action === 'left' && d.user_id) {
          const uid = d.user_id as string
          if (uid === me.id) return
          setParticipants((prev) => prev.filter((p) => p.id !== uid))
          removePeer(uid)
        }
      } else if (ev.type === 'meeting.updated') {
        const d = ev.data
        if (d && d.meeting_id === meeting.id && d.status === 'ended') {
          endedRef.current = true
          setStatus('ended')
          setAutoCloseLeft(5)
          void stopRecordingUpload()
          cleanupMedia()
        }
      } else if (ev.type === 'meeting.transcript') {
        const d = ev.data
        if (!d || d.meeting_id !== meeting.id || !d.segment) return
        const seg = d.segment as MeetingSegment
        setMinutes((prev) => {
          if (prev.segments.some((s) => s.id === seg.id)) return prev
          const ts = (s: MeetingSegment) => new Date(s.started_at || s.created_at).getTime()
          const next = [...prev.segments, seg].sort((a, b) => ts(a) - ts(b) || new Date(a.created_at).getTime() - new Date(b.created_at).getTime())
          return { ...prev, segments: next }
        })
      } else if (ev.type === 'meeting.summary') {
        const d = ev.data
        if (!d || d.meeting_id !== meeting.id) return
        setMinutes((prev) => ({
          ...prev,
          status: d.status || prev.status,
          summary: d.summary || prev.summary,
          error: d.error || '',
          model: d.model || prev.model,
        }))
      }
    }

    const off = realtime.addListener(onEvent)

    async function start() {
      let aiCfg = { asr_ready: false, llm_ready: false, chunk_seconds: 6, upload_concurrency: 2 }
      try {
        const cfg = await api.clientConfig()
        iceRef.current = cfg.ice_servers || []
        aiCfg = { ...aiCfg, ...(cfg.meeting_ai || {}) }
      } catch {
        iceRef.current = []
      }
      if (disposed) return
      aiConfigRef.current = aiCfg
      asrReady = !!aiCfg.asr_ready
      currentChunkSeconds = Math.max(2, Number(aiCfg.chunk_seconds) || 6)
      maxConcurrentUploads = Math.max(1, Number(aiCfg.upload_concurrency) || 2)
      setAiStatus(aiCfg)
      setAiLoaded(true)

      let m: Meeting
      try {
        m = alreadyJoined ? await api.getMeeting(meeting.id) : await api.joinMeeting(meeting.id)
        if (m.status !== 'active') throw new Error('会议已结束')
      } catch (err) {
        if (disposed) return
        endedRef.current = true
        setError(friendlyError(err, '加入会议失败'))
        setStatus('ended')
        cleanupMedia()
        return
      }
      if (disposed) return
      participantsRef.current = m.participants || []
      setParticipants(m.participants || [])
      setStatus('joined')

      const wantVideo = meeting.media === 'video'
      let stream: MediaStream | null = null
      if (isVirtualDeviceEnabled()) {
        stream = createFakeStream(wantVideo, me.display_name)
        setNotice('测试模式：正在使用虚拟摄像头/麦克风（可在系统设置中关闭）')
      } else if (typeof navigator.mediaDevices?.getUserMedia === 'function') {
        const audioConstraints = buildAudioConstraints(getPreferredMicId())
        const videoConstraints = buildVideoConstraints(getPreferredCameraId())
        try {
          stream = await getMediaWithTimeout(
            { audio: audioConstraints, video: wantVideo ? videoConstraints : false },
            5000,
          )
        } catch {
          try {
            stream = await getMediaWithTimeout({ audio: audioConstraints, video: false }, 2000)
            camOnRef.current = false
            setCamOn(false)
            if (wantVideo) setNotice('无法打开摄像头，已仅使用麦克风；可在会中点击摄像头重新开启')
          } catch {
            setNotice('未能获取麦克风/摄像头权限，你将以旁听方式加入（请检查浏览器权限，或到系统设置进行设备调试）')
          }
        }
      } else {
        setNotice('当前浏览器不支持音视频采集，你将以旁听方式加入')
      }
      if (disposed) {
        stopMediaStream(stream)
        return
      }
      if (stream) {
        localStreamRef.current = stream
        setLocalStream(stream)
        const hasVideo = stream.getVideoTracks().length > 0
        camOnRef.current = hasVideo
        if (!hasVideo) setCamOn(false)
      } else {
        camOnRef.current = false
        setCamOn(false)
      }

      ready = true
      const queued = pendingEvents.splice(0)
      queued.forEach((ev) => handleEvent(ev))

      for (const p of m.participants || []) {
        if (p.id === me.id) continue
        ensurePeer(p.id)
        if (me.id < p.id) negotiate(p.id)
      }
      sendMediaState()

      // If ASR is configured, capture microphone PCM in chunks sized for the
      // selected model and upload them with bounded concurrency.
      if (asrReady && stream && stream.getAudioTracks().length > 0) {
        try {
          pcmRecorderRef.current = startPcmChunkRecorder(stream, enqueueAudioChunk, currentChunkSeconds * 1000)
        } catch (err) {
          console.warn('meeting recorder start failed', err)
        }
      }
    }

    start()

    return () => {
      disposed = true
      closedRef.current = true
      off()
      void stopRecordingUpload()
      cleanupMedia()
      if (!endedRef.current) {
        api.leaveMeeting(meeting.id).catch(() => {})
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Other participants: when the meeting is ended by someone else, show the
  // "meeting ended" screen briefly and close the window automatically.
  useEffect(() => {
    if (autoCloseLeft === null) return
    if (autoCloseLeft <= 0) {
      // Close right away; any pending recording upload keeps running in the background.
      onClose()
      return
    }
    const timer = window.setTimeout(() => {
      setAutoCloseLeft((v) => (v === null ? null : v - 1))
    }, 1000)
    return () => window.clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoCloseLeft])

  function toggleMic() {
    const next = !micOn
    micOnRef.current = next
    localStreamRef.current?.getAudioTracks().forEach((t) => {
      t.enabled = next
    })
    setMicOn(next)
    if (!next) {
      displayLevelRef.current = 0
      micBarsRef.current = 0
      setMicBars(0)
    }
    sendMediaRef.current?.()
  }

  async function toggleCam() {
    if (camBusy) return
    if (camOnRef.current) {
      // Release the camera hardware immediately: stop the track (camera light
      // turns off) and stop sending video frames to peers.
      const lstream = localStreamRef.current
      if (lstream) {
        const vts = lstream.getVideoTracks()
        vts.forEach((t) => {
          try {
            t.stop()
          } catch {
            // ignore
          }
          try {
            lstream.removeTrack(t)
          } catch {
            // ignore
          }
        })
        const nextStream = new MediaStream(lstream.getTracks())
        localStreamRef.current = nextStream
        setLocalStream(nextStream)
      }
      pcsRef.current.forEach((_, peerId) => {
        const sender = videoSendersRef.current.get(peerId)
        if (sender) {
          sender.replaceTrack(null).catch(() => {})
        }
      })
      camOnRef.current = false
      setCamOn(false)
      sendMediaRef.current?.()
      return
    }
    setCamBusy(true)
    try {
      let videoTrack: MediaStreamTrack | null = null
      if (isVirtualDeviceEnabled()) {
        const fake = createFakeStream(true, me.display_name, false)
        videoTrack = fake.getVideoTracks()[0] || null
      } else if (typeof navigator.mediaDevices?.getUserMedia === 'function') {
        const media = await getMediaWithTimeout(
          { video: buildVideoConstraints(getPreferredCameraId()), audio: false },
          5000,
        )
        videoTrack = media.getVideoTracks()[0] || null
      }
      if (!videoTrack) throw new Error('无法打开摄像头')
      if (closedRef.current || endedRef.current) {
        videoTrack.stop()
        return
      }
      const lstream = localStreamRef.current
      if (!lstream) {
        videoTrack.stop()
        throw new Error('当前设备不可用')
      }
      lstream.addTrack(videoTrack)
      const nextStream = new MediaStream(lstream.getTracks())
      localStreamRef.current = nextStream
      setLocalStream(nextStream)
      camOnRef.current = true
      setCamOn(true)
      const needRenegotiate: string[] = []
      pcsRef.current.forEach((pc, peerId) => {
        const sender = videoSendersRef.current.get(peerId)
        if (sender) {
          sender.replaceTrack(videoTrack).catch(() => {})
        } else {
          try {
            const s = pc.addTrack(videoTrack, nextStream)
            videoSendersRef.current.set(peerId, s)
            needRenegotiate.push(peerId)
          } catch {
            // ignore
          }
        }
      })
      for (const peerId of needRenegotiate) {
        if (me.id < peerId) {
          renegotiateRef.current(peerId)
        } else {
          realtime.send({ type: 'rtc.signal', to_user_id: peerId, meeting_id: meeting.id, data: { type: 'renegotiate' } })
        }
      }
      sendMediaRef.current?.()
    } catch (err) {
      camOnRef.current = false
      setCamOn(false)
      setNotice(describeMediaError(err, '无法打开摄像头，请检查设备连接与浏览器权限'))
    } finally {
      setCamBusy(false)
    }
  }

  async function toggleDevicePanel() {
    const next = !showDevices
    setShowDevices(next)
    setDeviceNotice('')
    if (next) {
      setPrefMic(getPreferredMicId())
      setPrefCam(getPreferredCameraId())
      try {
        if (navigator.mediaDevices?.enumerateDevices) {
          const list = await navigator.mediaDevices.enumerateDevices()
          setMicDevices(list.filter((d) => d.kind === 'audioinput'))
          setCamDevices(list.filter((d) => d.kind === 'videoinput'))
        }
      } catch (err) {
        setDeviceNotice(describeMediaError(err, '无法读取设备列表'))
      }
    }
  }

  async function chooseDevice(kind: 'audioinput' | 'videoinput', deviceId: string) {
    if (deviceSwitching) return
    if (kind === 'audioinput') {
      setPrefMic(deviceId)
      setPreferredMicId(deviceId)
    } else {
      setPrefCam(deviceId)
      setPreferredCameraId(deviceId)
    }
    setDeviceSwitching(true)
    setDeviceNotice('正在切换设备…')
    try {
      await applyDeviceRef.current(kind, deviceId)
      setDeviceNotice(kind === 'audioinput' ? '麦克风已切换' : camOnRef.current ? '摄像头已切换' : '摄像头将在下次开启时生效')
    } catch (err) {
      setDeviceNotice(describeMediaError(err, '切换设备失败，请稍后重试'))
    } finally {
      setDeviceSwitching(false)
    }
  }

  function handleLeave() {
    void stopUploadRef.current()
    onClose()
  }

  async function handleEnd() {
    setEnding(true)
    try {
      // Flush the final audio chunk to the background upload queue, but do not
      // block ending the meeting on slow transcription of all queued chunks.
      void stopUploadRef.current()
      await api.endMeeting(meeting.id)
      endedRef.current = true
      onClose()
    } catch (err) {
      setEnding(false)
      setNotice(friendlyError(err, '结束会议失败'))
    }
  }

  async function regenerateSummary() {
    setMinutes((prev) => ({ ...prev, status: 'generating', error: '' }))
    try {
      await api.generateMeetingSummary(meeting.id)
    } catch (err) {
      setMinutes((prev) => ({
        ...prev,
        status: 'failed',
        error: friendlyError(err, '生成摘要失败'),
      }))
    }
  }

  const remoteParticipants = participants.filter((p) => p.id !== me.id)
  const title = displayTitle(meeting.title)

  return (
    <>
      <div className="meeting-overlay">
        <div className="meeting-window">
          <header className="meeting-header">
            <div className="meeting-header-left">
              <span className="meeting-badge">会议</span>
              <strong>{title}</strong>
              <span className="meeting-count">{participants.length} 人在会议中</span>
            </div>
            <div className="meeting-header-right">
              {status !== 'ended' && (
                <button type="button" className="meeting-invite-btn" title="邀请成员加入会议" onClick={() => setShowInvite(true)}>
                  <IconUserPlus />
                  <span>邀请成员</span>
                </button>
              )}
              <span>{status === 'connecting' ? '正在连接…' : status === 'joined' ? '已连接' : ''}</span>
            </div>
          </header>
        {(notice || error) && <div className="meeting-notice">{error || notice}</div>}
        <div className="meeting-body">
          {status === 'ended' ? (
            <div className="meeting-ended">
              <div className="meeting-ended-text">{error || '会议已结束'}</div>
              <div className="meeting-ended-actions">
                {aiConfigRef.current.asr_ready && minutes.status !== 'ready' && minutes.status !== 'empty' && minutes.status !== 'no_llm' && (
                  <span className="meeting-ended-hint">正在整理会议记录与纪要，请稍候…</span>
                )}
                {autoCloseLeft !== null && autoCloseLeft > 0 && (
                  <span className="meeting-ended-hint">窗口将在 {autoCloseLeft} 秒后自动关闭</span>
                )}
                <button className="btn btn-primary" onClick={() => void handleLeave()}>
                  关闭
                </button>
              </div>
            </div>
          ) : (
            <div className={`meeting-grid count-${Math.min(Math.max(participants.length, 1), 4)}`}>
              <VideoTile user={me} stream={localStream} muted videoOn={camOn} isSelf />
              {remoteParticipants.map((p) => (
                <VideoTile key={p.id} user={p} stream={remoteStreams[p.id] || null} videoOn={remoteMedia[p.id]?.video === true} />
              ))}
            </div>
          )}

          <aside className="meeting-side">
            <div className="meeting-side-head">
              <span>会议记录</span>
              {minutes.status === 'generating' && <span className="meeting-side-badge">正在整理纪要…</span>}
              {uploadingTranscript && <span className="meeting-side-badge">正在实时转写…</span>}
            </div>
            {aiLoaded && !aiStatus.asr_ready && (
              <div className="meeting-side-note">语音记录与智能纪要尚未开启。开启后，会议会自动整理每位成员的发言并生成摘要。</div>
            )}
            {aiLoaded && aiStatus.asr_ready && !aiStatus.llm_ready && (
              <div className="meeting-side-note">语音记录已开启；智能摘要尚未开启，将仅保存发言记录。</div>
            )}
            <div className="meeting-transcript">
              {minutes.segments.length === 0 ? (
                <div className="meeting-side-empty">
                  {!aiLoaded
                    ? '正在准备会议记录…'
                    : status === 'ended'
                      ? aiStatus.asr_ready
                        ? '正在整理发言记录，请稍候…'
                        : '本场会议暂无发言记录。'
                      : aiStatus.asr_ready
                        ? '正在实时转写，会议中的发言会陆续显示在这里…'
                        : '开启语音记录后，这里会显示每位成员的发言。'}
                </div>
              ) : (
                minutes.segments.map((seg) => (
                  <div className="transcript-item" key={seg.id}>
                    <div className="transcript-meta">
                      <span className="transcript-speaker">{seg.speaker_name}</span>
                      {seg.started_at && (
                        <span className="transcript-time">
                          {new Date(seg.started_at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}
                        </span>
                      )}
                    </div>
                    <div className="transcript-text">{seg.text}</div>
                  </div>
                ))
              )}
            </div>
            <div className="meeting-summary-box">
              <div className="meeting-summary-box-head">
                <span>会议纪要</span>
                {(minutes.status === 'ready' || minutes.status === 'failed') && (
                  <button type="button" className="link-btn" onClick={() => void regenerateSummary()}>
                    重新整理
                  </button>
                )}
              </div>
              {minutes.status === 'ready' && minutes.summary && (
                <div className="meeting-summary-text">
                  <RichText
                    text={minutes.summary}
                    mentions={orgMembers.map((m) => ({ id: m.id, name: m.display_name }))}
                    currentUserId={me.id}
                    onMentionClick={onOpenProfile}
                  />
                </div>
              )}
              {minutes.status === 'generating' && <div className="meeting-side-note">正在整理会议纪要，请稍候…</div>}
              {minutes.status === 'failed' && (
                <div className="meeting-side-note error">
                  会议纪要生成失败，请稍后重试。
                  <button type="button" className="link-btn" onClick={() => void regenerateSummary()}>
                    重试
                  </button>
                </div>
              )}
              {minutes.status === 'no_llm' && <div className="meeting-side-note">已保存发言记录；智能摘要尚未开启。</div>}
              {minutes.status === 'empty' && <div className="meeting-side-note">本场会议没有可整理的有效发言内容。</div>}
              {(minutes.status === 'none' || minutes.status === '') && (
                <div className="meeting-side-note">
                  {aiStatus.asr_ready
                    ? status === 'ended'
                      ? '正在整理最终会议纪要，完成后会自动生成会议文档并发送到会话。'
                      : '开始发言后，会议纪要会自动整理并持续更新；会议结束后会沉淀为会议文档发送到会话。'
                    : '会议结束后，发言记录与纪要会显示在这里。'}
                </div>
              )}
              {minutes.status === 'ready' && status !== 'ended' && (
                <div className="meeting-side-note">会议纪要会随发言持续更新，结束后自动生成会议文档。</div>
              )}
            </div>
          </aside>
        </div>
        <footer className="meeting-controls">
          <div className="meeting-controls-left">
            {status !== 'ended' && (
              <div className="meeting-device-wrap">
                <button type="button" className={`meeting-ctrl${showDevices ? ' active' : ''}`} onClick={() => void toggleDevicePanel()}>
                  🎛 设备
                </button>
                {showDevices && (
                  <div className="meeting-device-panel">
                    <div className="meeting-device-title">会议设备</div>
                    <label className="meeting-device-field">
                      <span>麦克风</span>
                      <select
                        value={prefMic}
                        disabled={deviceSwitching}
                        onChange={(e) => void chooseDevice('audioinput', e.target.value)}
                      >
                        {micDevices.length === 0 && <option value="">系统默认麦克风</option>}
                        {micDevices.map((d, i) => (
                          <option key={d.deviceId || i} value={d.deviceId}>
                            {d.label || `麦克风 ${i + 1}`}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="meeting-device-field">
                      <span>摄像头</span>
                      <select
                        value={prefCam}
                        disabled={deviceSwitching}
                        onChange={(e) => void chooseDevice('videoinput', e.target.value)}
                      >
                        {camDevices.length === 0 && <option value="">系统默认摄像头</option>}
                        {camDevices.map((d, i) => (
                          <option key={d.deviceId || i} value={d.deviceId}>
                            {d.label || `摄像头 ${i + 1}`}
                          </option>
                        ))}
                      </select>
                    </label>
                    {deviceNotice && <div className="meeting-device-notice">{deviceNotice}</div>}
                    <div className="meeting-device-hint">选择会自动保存，下次入会继续使用；也可以到「设置 → 视频会议」中调整。</div>
                  </div>
                )}
              </div>
            )}
          </div>
          <div className="meeting-controls-center">
            <div className="meeting-mic-control">
              <div className={`mic-bars${micOn ? '' : ' muted'}`} title="麦克风音量" aria-label="麦克风音量">
                {[0, 1, 2, 3, 4].map((i) => (
                  <span key={i} className={`mic-bar${micOn && i < micBars ? ' on' : ''}`} style={{ height: `${6 + i * 4}px` }} />
                ))}
              </div>
              <button className={`meeting-ctrl${micOn ? '' : ' off'}`} onClick={toggleMic}>
                {micOn ? '🎤 麦克风' : '🔇 麦克风已关'}
              </button>
            </div>
            <button className={`meeting-ctrl${camOn ? '' : ' off'}`} disabled={camBusy} onClick={() => void toggleCam()}>
              {camBusy ? '📷 正在打开摄像头…' : camOn ? '📹 摄像头' : '📷 摄像头已关'}
            </button>
            {meeting.created_by === me.id && status !== 'ended' && (
              <button className="meeting-ctrl danger" disabled={ending} onClick={handleEnd}>
                {ending ? '处理中…' : '结束会议'}
              </button>
            )}
            <button className="meeting-ctrl leave" onClick={() => void handleLeave()}>
              离开会议
            </button>
          </div>
          <div className="meeting-controls-right" />
        </footer>
      </div>
      </div>
      {showInvite && status !== 'ended' && (
        <MemberPickerModal
          title="邀请成员加入会议"
          members={orgMembers}
          excludeIds={participants.map((p) => p.id)}
          confirmLabel="邀请"
          onClose={() => setShowInvite(false)}
          onSubmit={async (ids) => {
            const res = await api.inviteMeetingMembers(meeting.id, ids)
            const count = res.invites?.length ?? 0
            notify(count > 0 ? `已邀请 ${count} 人加入会议` : '所选成员已在会议中')
          }}
        />
      )}
    </>
  )
}

function VideoTile({
  user,
  stream,
  muted,
  videoOn,
  isSelf,
}: {
  user: User
  stream: MediaStream | null
  muted?: boolean
  videoOn: boolean
  isSelf?: boolean
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null)

  useEffect(() => {
    const el = videoRef.current
    if (!el) return
    if (el.srcObject !== stream) {
      el.srcObject = stream
    }
    if (stream) el.play().catch(() => {})
  }, [stream])

  const hasVideo = !!stream && stream.getVideoTracks().some((t) => t.readyState === 'live') && videoOn

  return (
    <div className="tile">
      {stream && <video ref={videoRef} autoPlay playsInline muted={muted} className={hasVideo ? 'tile-video' : 'tile-video audio-only'} />}
      {!hasVideo && (
        <div className="tile-avatar">
          <Avatar name={user.display_name} color={user.avatar_color} size={84} />
        </div>
      )}
      <div className="tile-name">{isSelf ? '我' : user.display_name}</div>
    </div>
  )
}
