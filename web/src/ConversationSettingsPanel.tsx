import { friendlyError } from './errors'
import { useEffect, useMemo, useState } from 'react'
import type { Conversation, User } from './types'
import { Avatar } from './components/Avatar'
import { conversationPeer, conversationTitle } from './ConversationList'

interface Props {
  conversation: Conversation
  me: User
  onClose: () => void
  onOpenProfile: (userId: string) => void
  onAddMembers: () => void
  onRename: (name: string) => Promise<void>
  onToggleSetting: (patch: { muted?: boolean; pinned?: boolean }) => Promise<void>
  onClearHistory: () => Promise<void>
  onLeave: () => Promise<void>
}

export function ConversationSettingsPanel({
  conversation,
  me,
  onClose,
  onOpenProfile,
  onAddMembers,
  onRename,
  onToggleSetting,
  onClearHistory,
  onLeave,
}: Props) {
  const isGroup = conversation.type === 'group'
  const [memberKeyword, setMemberKeyword] = useState('')
  const [name, setName] = useState(conversation.name || '')
  const [savingName, setSavingName] = useState(false)
  const [nameError, setNameError] = useState('')
  const [actionError, setActionError] = useState('')

  useEffect(() => {
    setName(conversation.name || '')
    setNameError('')
  }, [conversation.id, conversation.name])

  const title = conversationTitle(conversation, me)
  const peer = conversationPeer(conversation, me)

  const filteredMembers = useMemo(() => {
    const k = memberKeyword.trim().toLowerCase()
    const list = conversation.members
    if (!k) return list
    return list.filter((m) => m.display_name.toLowerCase().includes(k) || m.username.toLowerCase().includes(k))
  }, [conversation.members, memberKeyword])

  async function saveName() {
    const trimmed = name.trim()
    if (!isGroup || savingName) return
    if (trimmed === (conversation.name || '')) return
    if (!trimmed) {
      setNameError('群名称不能为空')
      return
    }
    setSavingName(true)
    setNameError('')
    try {
      await onRename(trimmed)
    } catch (err) {
      setNameError(friendlyError(err, '修改群名称失败'))
    } finally {
      setSavingName(false)
    }
  }

  async function toggle(patch: { muted?: boolean; pinned?: boolean }) {
    try {
      await onToggleSetting(patch)
    } catch {
      // errors are surfaced by the parent
    }
  }

  async function handleClear() {
    if (!window.confirm('确定清空本会话的聊天记录？清空后仅对你生效，无法恢复。')) return
    setActionError('')
    try {
      await onClearHistory()
    } catch (err) {
      setActionError(friendlyError(err, '清空聊天记录失败，请稍后重试'))
    }
  }

  async function handleLeave() {
    if (!window.confirm('确定退出该群聊？退出后将不再接收此群消息。')) return
    setActionError('')
    try {
      await onLeave()
    } catch (err) {
      setActionError(friendlyError(err, '退出群聊失败，请稍后重试'))
    }
  }

  async function copyId() {
    try {
      await navigator.clipboard.writeText(conversation.id)
    } catch {
      // ignore
    }
  }

  return (
    <div className="drawer-backdrop" onClick={onClose}>
      <aside className="conv-settings-panel" onClick={(e) => e.stopPropagation()}>
        <div className="conv-settings-head">
          <div className="conv-settings-title">设置</div>
          <button className="icon-btn" title="关闭" onClick={onClose}>
            ×
          </button>
        </div>
        <div className="conv-settings-body">
          {actionError && <div className="conv-settings-error">{actionError}</div>}
          <div className="conv-settings-summary">
            <Avatar
              name={title}
              color={peer ? peer.avatar_color : 'var(--primary)'}
              size={42}
              square={isGroup}
            />
            <div className="conv-settings-summary-info">
              <div className="conv-settings-name">{title}</div>
              <div className="conv-settings-sub">
                {isGroup ? `${conversation.members.length} 位成员` : '单聊'}
              </div>
            </div>
          </div>

          {isGroup && (
            <section className="conv-settings-section">
              <div className="conv-settings-section-title">群聊名称</div>
              <div className="conv-rename-row">
                <input
                  value={name}
                  onChange={(e) => {
                    setName(e.target.value)
                    setNameError('')
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') saveName()
                  }}
                  placeholder="群聊名称"
                  maxLength={64}
                />
                <button
                  className="btn btn-primary btn-sm"
                  disabled={savingName || !name.trim() || name.trim() === (conversation.name || '')}
                  onClick={saveName}
                >
                  保存
                </button>
              </div>
              {nameError && <div className="auth-error">{nameError}</div>}
            </section>
          )}

          <section className="conv-settings-section">
            <div className="conv-settings-section-head">
              <span className="conv-settings-section-title">群成员 · {conversation.members.length}</span>
              <button className="btn btn-ghost btn-sm" onClick={onAddMembers}>
                ＋ {isGroup ? '添加成员' : '拉人创建群聊'}
              </button>
            </div>
            <div className="conv-member-search">
              <input
                value={memberKeyword}
                onChange={(e) => setMemberKeyword(e.target.value)}
                placeholder="搜索成员"
              />
            </div>
            <div className="conv-member-list">
              {filteredMembers.map((m) => (
                <button key={m.id} className="conv-member-row" onClick={() => onOpenProfile(m.id)}>
                  <Avatar name={m.display_name} color={m.avatar_color} size={30} />
                  <span className="conv-member-name">{m.display_name}</span>
                  <span className="conv-member-username">@{m.username}</span>
                  {m.is_super_admin ? (
                    <span className="tag tag-super">超级管理员</span>
                  ) : m.is_platform_admin ? (
                    <span className="tag tag-platform">平台管理员</span>
                  ) : null}
                </button>
              ))}
              {filteredMembers.length === 0 && <div className="empty-small">没有匹配的成员</div>}
            </div>
          </section>

          <section className="conv-settings-section">
            <div className="conv-settings-section-title">会话设置</div>
            <label className="conv-switch-row">
              <input
                type="checkbox"
                checked={!!conversation.pinned}
                onChange={(e) => toggle({ pinned: e.target.checked })}
              />
              <span>置顶会话</span>
            </label>
            <label className="conv-switch-row">
              <input
                type="checkbox"
                checked={!!conversation.muted}
                onChange={(e) => toggle({ muted: e.target.checked })}
              />
              <span>消息免打扰</span>
            </label>
            <div className="conv-settings-hint">置顶的会话会排在最前；免打扰后不再显示未读提醒。</div>
          </section>

          <section className="conv-settings-section">
            <button className="conv-danger-row" onClick={handleClear}>
              🗑 清空聊天记录
            </button>
            {isGroup && (
              <button className="conv-danger-row red" onClick={handleLeave}>
                ⏻ 退出群聊
              </button>
            )}
          </section>

          <div className="conv-settings-id">
            <span>会话 ID：</span>
            <code>{conversation.id}</code>
            <button className="icon-btn" title="复制会话 ID" onClick={copyId}>
              ⧉
            </button>
          </div>
        </div>
      </aside>
    </div>
  )
}
