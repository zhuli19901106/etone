import { useEffect, useState } from 'react'
import type { UserStatus } from './types'
import { activeUserStatus, formatStatusExpires } from './util'

export function StatusBadge({
  status,
  className = '',
  showExpiry = false,
}: {
  status?: UserStatus | null
  className?: string
  showExpiry?: boolean
}) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!status?.expires_at) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 30000)
    return () => window.clearInterval(timer)
  }, [status?.expires_at])
  const active = activeUserStatus(status, now)
  if (!active) return null
  const expires = formatStatusExpires(active.expires_at)
  return (
    <span
      className={`user-status-badge${className ? ` ${className}` : ''}`}
      title={expires ? `${active.text} · ${expires}` : active.text}
    >
      <span className="user-status-emoji">{active.emoji || '💬'}</span>
      <span className="user-status-text">
        {active.text}
        {showExpiry && expires ? <span className="user-status-expiry"> · {expires}</span> : null}
      </span>
    </span>
  )
}
