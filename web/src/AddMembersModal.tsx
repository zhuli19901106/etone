import { friendlyError } from './errors'
import { useMemo, useState, type FormEvent } from 'react'
import type { Conversation, OrgMember } from './types'
import { Avatar } from './components/Avatar'
import { conversationTitle } from './ConversationList'
import type { User } from './types'

interface Props {
  conversation: Conversation
  orgMembers: OrgMember[]
  me: User
  onClose: () => void
  onSubmit: (userIds: string[], name?: string) => Promise<void>
}

export function AddMembersModal({ conversation, orgMembers, me, onClose, onSubmit }: Props) {
  const isDirect = conversation.type === 'direct'
  const existingIds = useMemo(() => new Set(conversation.members.map((m) => m.id)), [conversation.members])
  const candidates = useMemo(
    () => orgMembers.filter((m) => !existingIds.has(m.id)),
    [orgMembers, existingIds],
  )
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [keyword, setKeyword] = useState('')
  const [groupName, setGroupName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const filtered = useMemo(() => {
    const k = keyword.trim().toLowerCase()
    if (!k) return candidates
    return candidates.filter((m) => m.display_name.toLowerCase().includes(k) || m.username.toLowerCase().includes(k))
  }, [candidates, keyword])

  function toggle(id: string) {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  async function submit(e?: FormEvent) {
    e?.preventDefault()
    if (selected.size === 0 || busy) return
    setBusy(true)
    setError('')
    try {
      await onSubmit(Array.from(selected), isDirect ? groupName.trim() : undefined)
    } catch (err) {
      setError(friendlyError(err, '操作失败'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal add-members-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-title">{isDirect ? '拉人创建群聊' : '添加群成员'}</div>
        {isDirect && (
          <div className="add-members-hint">
            将「{conversationTitle(conversation, me)}」与所选成员组成一个新群聊，历史消息会保留。
          </div>
        )}
        {isDirect && (
          <label className="modal-field">
            <span>群名称（可选）</span>
            <input
              value={groupName}
              onChange={(e) => setGroupName(e.target.value)}
              placeholder="留空则自动以成员姓名命名"
              maxLength={64}
            />
          </label>
        )}
        <div className="add-members-search">
          <input value={keyword} onChange={(e) => setKeyword(e.target.value)} placeholder="搜索组织成员" />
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
          {filtered.length === 0 && <div className="empty-small">{candidates.length === 0 ? '组织里没有其他可选成员了' : '没有匹配的成员'}</div>}
        </div>
        {error && <div className="auth-error">{error}</div>}
        <div className="modal-actions">
          <span className="add-members-count">已选 {selected.size} 人</span>
          <button className="btn btn-ghost" onClick={onClose}>
            取消
          </button>
          <button className="btn btn-primary" disabled={selected.size === 0 || busy} onClick={() => submit()}>
            {busy ? '处理中…' : isDirect ? '创建群聊' : '添加'}
          </button>
        </div>
      </div>
    </div>
  )
}
