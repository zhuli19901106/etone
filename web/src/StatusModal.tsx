import { useState } from 'react'
import { api } from './api'
import { friendlyError } from './errors'
import type { User, UserStatus } from './types'
import { activeUserStatus } from './util'
import { StatusBadge } from './StatusBadge'

type ExpiryKey = 'never' | '30m' | '1h' | '4h' | '8h' | 'end_of_day' | 'custom'

interface Props {
  current: UserStatus | null | undefined
  onClose: () => void
  onSaved: (user: User) => void
  notify: (msg: string) => void
}

const STATUS_PRESETS: { emoji: string; text: string; duration: ExpiryKey }[] = [
  { emoji: '🙅', text: '请勿打扰', duration: '1h' },
  { emoji: '📅', text: '会议中', duration: '1h' },
  { emoji: '☕', text: '休息中', duration: '1h' },
  { emoji: '🏖️', text: '休假中，有事可电联', duration: 'end_of_day' },
  { emoji: '✈️', text: '出差中', duration: 'end_of_day' },
  { emoji: '🚗', text: '正在路上', duration: '8h' },
  { emoji: '🍱', text: '就餐中', duration: '1h' },
  { emoji: '🎯', text: '专注工作中', duration: '1h' },
  { emoji: '🏠', text: '居家办公', duration: 'end_of_day' },
  { emoji: '📚', text: '学习中', duration: '1h' },
  { emoji: '🤒', text: '身体不适，稍后回复', duration: 'end_of_day' },
]

const STATUS_EMOJIS = [
  '💬', '🙅', '📅', '☕', '🏖️', '✈️',
  '🚗', '🍱', '🎯', '🏠', '📚', '🚌',
  '🚄', '🌅', '💼', '🤒', '🤝', '📞',
  '🛠️', '💻', '🎧', '🏃', '🚶', '🌙',
  '🍽️', '📦', '🧳', '🎉', '❤️', '👍',
  '✅', '💡', '📝', '🔕', '🌴', '🧘',
]

const EXPIRY_OPTIONS: { key: ExpiryKey; label: string }[] = [
  { key: 'never', label: '不自动过期' },
  { key: '30m', label: '30 分钟后' },
  { key: '1h', label: '1 小时后' },
  { key: '4h', label: '4 小时后' },
  { key: '8h', label: '8 小时后' },
  { key: 'end_of_day', label: '今天结束时（23:59）' },
  { key: 'custom', label: '自定义时间' },
]

function pad2(n: number) {
  return n < 10 ? `0${n}` : String(n)
}

function toLocalInput(d: Date) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

function toLocalInputFromIso(iso: string) {
  const d = new Date(iso)
  if (isNaN(d.getTime())) return ''
  return toLocalInput(d)
}

function durationLabel(key: ExpiryKey) {
  if (key === '30m') return '30 分钟后自动消失'
  if (key === '1h') return '1 小时后自动消失'
  if (key === '4h') return '4 小时后自动消失'
  if (key === '8h') return '8 小时后自动消失'
  if (key === 'end_of_day') return '今天结束自动消失'
  if (key === 'custom') return '自定义过期时间'
  return '不自动过期'
}

function computeExpiresAt(key: ExpiryKey, custom: string): string | null {
  const now = new Date()
  if (key === 'never') return null
  if (key === '30m') return new Date(now.getTime() + 30 * 60 * 1000).toISOString()
  if (key === '1h') return new Date(now.getTime() + 60 * 60 * 1000).toISOString()
  if (key === '4h') return new Date(now.getTime() + 4 * 60 * 60 * 1000).toISOString()
  if (key === '8h') return new Date(now.getTime() + 8 * 60 * 60 * 1000).toISOString()
  if (key === 'end_of_day') {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999)
    if (d.getTime() <= now.getTime()) throw new Error('今天即将结束，请选择其他过期时间')
    return d.toISOString()
  }
  if (!custom) throw new Error('请选择自动过期时间')
  const d = new Date(custom)
  if (isNaN(d.getTime())) throw new Error('自动过期时间格式错误')
  if (d.getTime() <= Date.now()) throw new Error('自动过期时间必须晚于当前时间')
  return d.toISOString()
}

export function StatusModal({ current, onClose, onSaved, notify }: Props) {
  const activeCurrent = activeUserStatus(current)
  const [view, setView] = useState<'list' | 'edit'>('list')
  const [editingCurrent, setEditingCurrent] = useState(false)
  const [emoji, setEmoji] = useState('💬')
  const [text, setText] = useState('')
  const [expiryKey, setExpiryKey] = useState<ExpiryKey>('never')
  const [customExpiry, setCustomExpiry] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  function beginEdit(nextEmoji: string, nextText: string, nextKey: ExpiryKey, nextCustom = '', isCurrent = false) {
    setEmoji(nextEmoji || '💬')
    setText(nextText)
    setExpiryKey(nextKey)
    setCustomExpiry(nextCustom)
    setEditingCurrent(isCurrent)
    setError('')
    setView('edit')
  }

  async function save() {
    if (busy) return
    const trimmed = text.trim()
    if (!trimmed) {
      setError('请输入状态名称')
      return
    }
    let expiresAt: string | null
    try {
      expiresAt = computeExpiresAt(expiryKey, customExpiry)
    } catch (err) {
      setError(err instanceof Error ? err.message : '自动过期时间错误')
      return
    }
    setBusy(true)
    setError('')
    try {
      const res = await api.updateMyStatus({ emoji: emoji || '💬', text: trimmed, expires_at: expiresAt })
      onSaved(res.user)
      notify(expiresAt ? '状态已更新，到期后会自动消失' : '状态已更新')
      onClose()
    } catch (err) {
      setError(friendlyError(err, '保存状态失败'))
    } finally {
      setBusy(false)
    }
  }

  async function clearStatus() {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const res = await api.updateMyStatus({ emoji: '', text: '', expires_at: null })
      onSaved(res.user)
      notify('已清除状态')
      onClose()
    } catch (err) {
      setError(friendlyError(err, '清除状态失败'))
    } finally {
      setBusy(false)
    }
  }

  if (view === 'edit') {
    return (
      <div className="modal-backdrop" onClick={onClose}>
        <div className="modal status-modal" onClick={(e) => e.stopPropagation()}>
          <div className="modal-title">{editingCurrent ? '调整状态' : '新建状态'}</div>
          <div className="status-edit-layout">
            <div className="status-edit-left">
              <div className="status-edit-preview" aria-label="状态图标预览">
                {emoji || '💬'}
              </div>
              <div className="status-emoji-grid">
                {STATUS_EMOJIS.map((e) => (
                  <button
                    key={e}
                    type="button"
                    className={`status-emoji-btn${e === emoji ? ' active' : ''}`}
                    onClick={() => setEmoji(e)}
                    title={`选择 ${e}`}
                  >
                    {e}
                  </button>
                ))}
              </div>
            </div>
            <div className="status-edit-right">
              <label className="status-field">
                <span>状态名称</span>
                <input
                  autoFocus
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                  placeholder="输入状态名称，例如：出差中、正在路上"
                  maxLength={40}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void save()
                  }}
                />
              </label>
              <label className="status-field">
                <span>自动过期</span>
                <select
                  value={expiryKey}
                  onChange={(e) => {
                    const next = e.target.value as ExpiryKey
                    if (next === 'custom' && !customExpiry) {
                      const later = new Date(Date.now() + 60 * 60 * 1000)
                      setCustomExpiry(toLocalInput(later))
                    }
                    setExpiryKey(next)
                    setError('')
                  }}
                >
                  {EXPIRY_OPTIONS.map((o) => (
                    <option key={o.key} value={o.key}>
                      {o.label}
                    </option>
                  ))}
                </select>
              </label>
              {expiryKey === 'custom' && (
                <label className="status-field">
                  <span>过期时间</span>
                  <input
                    type="datetime-local"
                    value={customExpiry}
                    min={toLocalInput(new Date())}
                    onChange={(e) => {
                      setCustomExpiry(e.target.value)
                      setError('')
                    }}
                  />
                </label>
              )}
              <div className="status-edit-hint">
                到期后状态会自动消失。例如正在出差、8 小时后到达，可选择 8 小时后自动过期。
              </div>
              {error && <div className="auth-error">{error}</div>}
            </div>
          </div>
          <div className="modal-actions">
            <button type="button" className="btn btn-ghost" onClick={() => setView('list')} disabled={busy}>
              返回
            </button>
            <button type="button" className="btn btn-primary" onClick={() => void save()} disabled={busy}>
              {busy ? '保存中…' : '保存'}
            </button>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal status-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-title">我的状态</div>
        {activeCurrent ? (
          <div className="status-current-card">
            <StatusBadge status={activeCurrent} showExpiry />
            <div className="status-current-actions">
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() =>
                  beginEdit(
                    activeCurrent.emoji || '💬',
                    activeCurrent.text,
                    activeCurrent.expires_at ? 'custom' : 'never',
                    activeCurrent.expires_at ? toLocalInputFromIso(activeCurrent.expires_at) : '',
                    true,
                  )
                }
                disabled={busy}
              >
                调整
              </button>
              <button type="button" className="btn btn-ghost btn-sm danger-text" onClick={() => void clearStatus()} disabled={busy}>
                清除
              </button>
            </div>
          </div>
        ) : (
          <div className="status-current-empty">当前没有设置状态</div>
        )}
        <div className="status-preset-title">常用状态</div>
        <div className="status-preset-list">
          {STATUS_PRESETS.map((p) => (
            <button
              key={p.text}
              type="button"
              className="status-preset-item"
              onClick={() => beginEdit(p.emoji, p.text, p.duration)}
            >
              <span className="status-preset-emoji">{p.emoji}</span>
              <span className="status-preset-body">
                <span className="status-preset-name">{p.text}</span>
                <span className="status-preset-sub">{durationLabel(p.duration)}</span>
              </span>
            </button>
          ))}
        </div>
        {error && <div className="auth-error">{error}</div>}
        <div className="modal-actions status-modal-actions">
          <button type="button" className="btn btn-ghost status-new-btn" onClick={() => beginEdit('💬', '', 'never')}>
            ＋ 新建状态
          </button>
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            关闭
          </button>
        </div>
      </div>
    </div>
  )
}
