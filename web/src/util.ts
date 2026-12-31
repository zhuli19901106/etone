import type { Message, UserStatus } from './types'

function pad(n: number) {
  return n < 10 ? `0${n}` : String(n)
}

export function formatClock(iso: string): string {
  const d = new Date(iso)
  if (isNaN(d.getTime())) return ''
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function formatListTime(iso?: string): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (isNaN(d.getTime())) return ''
  const now = new Date()
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()
  if (sameDay) return formatClock(iso)
  if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}/${d.getDate()}`
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`
}

export function formatDay(iso: string): string {
  const d = new Date(iso)
  if (isNaN(d.getTime())) return ''
  const now = new Date()
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()
  if (sameDay) return '今天'
  const y = new Date(now)
  y.setDate(now.getDate() - 1)
  if (d.getFullYear() === y.getFullYear() && d.getMonth() === y.getMonth() && d.getDate() === y.getDate()) return '昨天'
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`
}

export function formatSize(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '0 B'
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`
}

export function previewMessage(msg?: Message | null): string {
  if (!msg) return ''
  switch (msg.kind) {
    case 'text':
      return msg.content?.text || ''
    case 'file':
      return `[文件] ${msg.content?.file?.name || ''}`
    case 'meeting':
      return `[会议] ${msg.content?.title || ''}`
    case 'call': {
      const media = msg.content?.media === 'video' ? '视频通话' : '语音通话'
      const status = msg.content?.status
      const label = status === 'rejected' ? '已拒绝' : status === 'cancelled' ? '已取消' : '未接听'
      return `[${media}] ${label}`
    }
    case 'system':
      return msg.content?.text || ''
    case 'meeting_summary':
      return `[会议纪要] ${msg.content?.title || ''}`
    case 'meeting_doc':
      return `[会议文档] ${msg.content?.title || ''}`
    default:
      return ''
  }
}

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0:00'
  const total = Math.floor(seconds)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`
}

export function activeUserStatus(status?: UserStatus | null, now = Date.now()): UserStatus | null {
  if (!status || !status.text) return null
  if (status.expires_at) {
    const t = new Date(status.expires_at).getTime()
    if (Number.isFinite(t) && t <= now) return null
  }
  return status
}

export function formatStatusExpires(iso?: string | null): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (isNaN(d.getTime())) return ''
  const now = new Date()
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()
  if (sameDay) return `今天 ${hm} 过期`
  const tomorrow = new Date(now)
  tomorrow.setDate(now.getDate() + 1)
  if (d.getFullYear() === tomorrow.getFullYear() && d.getMonth() === tomorrow.getMonth() && d.getDate() === tomorrow.getDate()) {
    return `明天 ${hm} 过期`
  }
  return `${d.getMonth() + 1}月${d.getDate()}日 ${hm} 过期`
}

export function initials(name: string): string {
  const trimmed = (name || '?').trim()
  if (!trimmed) return '?'
  return trimmed.slice(0, 1).toUpperCase()
}
