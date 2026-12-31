import { useEffect, useState } from 'react'
import type { MeetingInviteInfo } from './types'
import { Avatar } from './components/Avatar'

interface Props {
  invite: MeetingInviteInfo
  onAccept: () => Promise<void> | void
  onReject: () => Promise<void> | void
}

// A short, gentle rising three-note chime (E5 - G5 - A5), repeated every 2.4s.
function useRingtone(active: boolean) {
  useEffect(() => {
    if (!active) return
    let ctx: AudioContext | null = null
    let timer = 0
    let stopped = false
    const playChime = () => {
      if (!ctx || stopped) return
      try {
        if (ctx.state === 'suspended') ctx.resume().catch(() => {})
        const now = ctx.currentTime
        const notes: [number, number][] = [
          [659.25, 0],
          [783.99, 0.22],
          [880.0, 0.44],
        ]
        for (const [freq, offset] of notes) {
          const osc = ctx.createOscillator()
          const gain = ctx.createGain()
          osc.type = 'sine'
          osc.frequency.value = freq
          const t = now + offset
          gain.gain.setValueAtTime(0.0001, t)
          gain.gain.exponentialRampToValueAtTime(0.11, t + 0.04)
          gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.4)
          osc.connect(gain)
          gain.connect(ctx.destination)
          osc.start(t)
          osc.stop(t + 0.45)
        }
      } catch {
        // ignore audio errors
      }
    }
    try {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
      if (AudioCtx) {
        ctx = new AudioCtx()
        if (ctx.state === 'suspended') ctx.resume().catch(() => {})
        playChime()
        timer = window.setInterval(playChime, 2400)
      }
    } catch {
      // ignore audio errors
    }
    return () => {
      stopped = true
      window.clearInterval(timer)
      ctx?.close().catch(() => {})
    }
  }, [active])
}

export function IncomingCallModal({ invite, onAccept, onReject }: Props) {
  const [busy, setBusy] = useState<'accept' | 'reject' | null>(null)
  const timeoutSeconds = invite.timeout_seconds && invite.timeout_seconds > 0 ? invite.timeout_seconds : 30
  const deadline = new Date(invite.created_at).getTime() + timeoutSeconds * 1000
  const [secondsLeft, setSecondsLeft] = useState(() => Math.max(0, Math.ceil((deadline - Date.now()) / 1000)))
  useRingtone(true)

  useEffect(() => {
    const tick = () => setSecondsLeft(Math.max(0, Math.ceil((deadline - Date.now()) / 1000)))
    tick()
    const timer = window.setInterval(tick, 500)
    return () => window.clearInterval(timer)
  }, [deadline])

  async function accept() {
    if (busy) return
    setBusy('accept')
    try {
      await onAccept()
    } finally {
      setBusy(null)
    }
  }

  async function reject() {
    if (busy) return
    setBusy('reject')
    try {
      await onReject()
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="incoming-call-backdrop">
      <div className="incoming-call-card" role="dialog" aria-label="会议邀请">
        <div className="incoming-call-rings">
          <span className="ring-wave" />
          <span className="ring-wave delay" />
          <Avatar name={invite.from_user.display_name} color={invite.from_user.avatar_color} size={58} />
        </div>
        <div className="incoming-call-info">
          <div className="incoming-call-title">
            {invite.direct_call
              ? `${invite.from_user.display_name} 邀请你进行${invite.media === 'video' ? '视频通话' : '语音通话'}`
              : `${invite.from_user.display_name} 邀请你加入会议`}
          </div>
          {!invite.direct_call && invite.title && <div className="incoming-call-sub">{invite.title}</div>}
          <div className="incoming-call-countdown">
            <span className="countdown-bar">
              <span
                className="countdown-fill"
                style={{ width: `${Math.min(100, (secondsLeft / timeoutSeconds) * 100)}%` }}
              />
            </span>
            <span>{secondsLeft > 0 ? `${secondsLeft} 秒内未接听将自动取消` : '邀请已超时'}</span>
          </div>
        </div>
        <div className="incoming-call-actions">
          <button type="button" className="call-btn reject" disabled={busy !== null} onClick={() => void reject()}>
            {busy === 'reject' ? '请稍候…' : invite.direct_call ? '拒绝' : '拒绝'}
          </button>
          <button type="button" className="call-btn accept" disabled={busy !== null} onClick={() => void accept()}>
            {busy === 'accept' ? (invite.direct_call ? '正在接听…' : '正在加入…') : invite.direct_call ? '接听' : '接听 / 加入'}
          </button>
        </div>
      </div>
    </div>
  )
}
