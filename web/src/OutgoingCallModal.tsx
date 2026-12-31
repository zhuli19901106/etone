import { useEffect, useState } from 'react'
import { Avatar } from './components/Avatar'

interface Props {
  target: { display_name: string; avatar_color: string }
  media: 'audio' | 'video'
  createdAt: string
  timeoutSeconds: number
  onCancel: () => void
}

export function OutgoingCallModal({ target, media, createdAt, timeoutSeconds, onCancel }: Props) {
  const deadline = new Date(createdAt).getTime() + timeoutSeconds * 1000
  const [secondsLeft, setSecondsLeft] = useState(() => Math.max(0, Math.ceil((deadline - Date.now()) / 1000)))

  useEffect(() => {
    const tick = () => setSecondsLeft(Math.max(0, Math.ceil((deadline - Date.now()) / 1000)))
    tick()
    const timer = window.setInterval(tick, 500)
    return () => window.clearInterval(timer)
  }, [deadline])

  return (
    <div className="incoming-call-backdrop">
      <div className="incoming-call-card outgoing-call-card" role="dialog" aria-label="正在呼叫">
        <div className="incoming-call-rings">
          <span className="ring-wave" />
          <span className="ring-wave delay" />
          <Avatar name={target.display_name} color={target.avatar_color} size={58} />
        </div>
        <div className="incoming-call-info">
          <div className="incoming-call-title">正在呼叫 {target.display_name}…</div>
          <div className="incoming-call-sub">{media === 'video' ? '视频通话' : '语音通话'}</div>
          <div className="incoming-call-countdown">
            <span className="countdown-bar">
              <span
                className="countdown-fill"
                style={{ width: `${Math.min(100, (secondsLeft / Math.max(1, timeoutSeconds)) * 100)}%` }}
              />
            </span>
            <span>{secondsLeft > 0 ? `${secondsLeft} 秒内无人接听将自动取消` : '对方未接听'}</span>
          </div>
        </div>
        <div className="incoming-call-actions">
          <button type="button" className="call-btn reject" onClick={onCancel}>
            取消呼叫
          </button>
        </div>
      </div>
    </div>
  )
}
