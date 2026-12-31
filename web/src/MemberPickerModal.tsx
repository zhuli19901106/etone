import { friendlyError } from './errors'
import { useMemo, useState } from 'react'
import { Avatar } from './components/Avatar'

export interface PickerMember {
  id: string
  display_name: string
  username: string
  avatar_color: string
  title?: string
}

interface Props {
  title: string
  subtitle?: string
  members: PickerMember[]
  excludeIds?: string[] | Set<string>
  confirmLabel?: string
  className?: string
  onClose: () => void
  onSubmit: (ids: string[]) => Promise<void>
}

export function MemberPickerModal({
  title,
  subtitle,
  members,
  excludeIds,
  confirmLabel = '确定',
  className = '',
  onClose,
  onSubmit,
}: Props) {
  const excluded = useMemo(() => {
    if (!excludeIds) return new Set<string>()
    return excludeIds instanceof Set ? excludeIds : new Set(excludeIds)
  }, [excludeIds])
  const candidates = useMemo(() => members.filter((m) => !excluded.has(m.id)), [members, excluded])
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [keyword, setKeyword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const filtered = useMemo(() => {
    const k = keyword.trim().toLowerCase()
    if (!k) return candidates
    return candidates.filter(
      (m) => m.display_name.toLowerCase().includes(k) || m.username.toLowerCase().includes(k),
    )
  }, [candidates, keyword])

  function toggle(id: string) {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  async function submit() {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await onSubmit(Array.from(selected))
      onClose()
    } catch (err) {
      setError(friendlyError(err, '操作失败'))
      setBusy(false)
    }
  }

  return (
    <div className={`modal-backdrop meeting-picker-backdrop ${className}`} onClick={onClose}>
      <div className="modal add-members-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-title">{title}</div>
        {subtitle && <div className="add-members-hint">{subtitle}</div>}
        <div className="add-members-search">
          <input value={keyword} onChange={(e) => setKeyword(e.target.value)} placeholder="搜索组织成员" autoFocus />
        </div>
        <div className="add-members-list">
          {filtered.map((m) => (
            <label key={m.id} className={`picker-item${selected.has(m.id) ? ' checked' : ''}`}>
              <input type="checkbox" checked={selected.has(m.id)} onChange={() => toggle(m.id)} />
              <Avatar name={m.display_name} color={m.avatar_color} size={30} />
              <span className="picker-name">{m.display_name}</span>
              <span className="picker-sub">
                @{m.username}
                {m.title ? ` · ${m.title}` : ''}
              </span>
            </label>
          ))}
          {filtered.length === 0 && (
            <div className="empty-small">{candidates.length === 0 ? '组织里没有其他可选成员了' : '没有匹配的成员'}</div>
          )}
        </div>
        {error && <div className="auth-error">{error}</div>}
        <div className="modal-actions">
          <span className="add-members-count">已选 {selected.size} 人</span>
          <button className="btn btn-ghost" onClick={onClose}>
            取消
          </button>
          <button className="btn btn-primary" disabled={busy} onClick={() => void submit()}>
            {busy ? '处理中…' : selected.size > 0 ? `${confirmLabel}（${selected.size}）` : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  )
}
