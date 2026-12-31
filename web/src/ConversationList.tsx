import { useMemo } from 'react'
import type { Conversation, User } from './types'
import { Avatar } from './components/Avatar'
import { formatListTime, previewMessage } from './util'
import { GlobalSearchPanel } from './GlobalSearchPanel'
import { usePersistentState } from './persist'

interface Props {
  conversations: Conversation[]
  activeId: string | null
  me: User
  online: Set<string>
  orgName?: string
  storageKey: string
  onSelect: (id: string) => void
  onNewGroup: () => void
  onOpenProfile: (userId: string) => void
  onOpenDepartment: (deptId: string) => void
  onOpenDoc: (docId: string) => void
}

export function conversationTitle(c: Conversation, me: User): string {
  if (c.type === 'group') return c.name || '群聊'
  const other = c.members.find((m) => m.id !== me.id)
  return other ? other.display_name : '私聊'
}

export function conversationPeer(c: Conversation, me: User): User | null {
  if (c.type !== 'direct') return null
  return c.members.find((m) => m.id !== me.id) || null
}

export function ConversationList({
  conversations,
  activeId,
  me,
  online,
  orgName,
  storageKey,
  onSelect,
  onNewGroup,
  onOpenProfile,
  onOpenDepartment,
  onOpenDoc,
}: Props) {
  const [keyword, setKeyword] = usePersistentState<string>(`conv_search:${storageKey}`, '')
  const sorted = useMemo(
    () =>
      [...conversations].sort((a, b) => {
        if (!!a.pinned !== !!b.pinned) return a.pinned ? -1 : 1
        const ta = a.last_message?.created_at || a.created_at
        const tb = b.last_message?.created_at || b.created_at
        return tb.localeCompare(ta)
      }),
    [conversations],
  )
  const query = keyword.trim()

  return (
    <section className="list-pane">
      <header className="list-header">
        <div>
          <div className="list-title">消息</div>
          {orgName && (
            <div className="list-org-name" title={orgName}>
              {orgName}
            </div>
          )}
        </div>
        <button className="icon-btn" title="发起群聊" onClick={onNewGroup}>
          ＋
        </button>
      </header>
      <div className="list-search">
        <input
          value={keyword}
          onChange={(e) => setKeyword(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') setKeyword('')
          }}
          placeholder="搜索人、群聊、组织、文档"
          aria-label="综合搜索人、群聊、组织层级和文档"
        />
      </div>
      {query ? (
        <GlobalSearchPanel
          query={query}
          onOpenPerson={(id) => {
            setKeyword('')
            onOpenProfile(id)
          }}
          onOpenGroup={(id) => {
            setKeyword('')
            onSelect(id)
          }}
          onOpenDepartment={(id) => {
            setKeyword('')
            onOpenDepartment(id)
          }}
          onOpenDoc={(id) => {
            setKeyword('')
            onOpenDoc(id)
          }}
        />
      ) : (
        <div className="conv-list">
          {sorted.length === 0 && <div className="empty-small">暂无会话，去「通讯录」找人聊聊吧</div>}
          {sorted.map((c) => {
            const title = conversationTitle(c, me)
            const peer = conversationPeer(c, me)
            const avatarColor = peer ? peer.avatar_color : '#7f8ba3'
            return (
              <button key={c.id} className={`conv-item${c.id === activeId ? ' active' : ''}`} onClick={() => onSelect(c.id)}>
                <Avatar name={title} color={avatarColor} size={40} online={peer ? online.has(peer.id) : undefined} />
                <div className="conv-body">
                  <div className="conv-top">
                    <span className="conv-name">
                      {c.pinned && (
                        <span className="conv-flag" title="已置顶">
                          📌
                        </span>
                      )}
                      {c.muted && (
                        <span className="conv-flag" title="消息免打扰">
                          🔕
                        </span>
                      )}
                      {title}
                    </span>
                    {c.last_message && <span className="conv-time">{formatListTime(c.last_message.created_at)}</span>}
                  </div>
                  <div className="conv-bottom">
                    <span className="conv-preview">{previewMessage(c.last_message) || '开始聊天吧'}</span>
                    {c.unread > 0 && !c.muted && <span className="unread-badge">{c.unread > 99 ? '99+' : c.unread}</span>}
                  </div>
                </div>
              </button>
            )
          })}
        </div>
      )}
    </section>
  )
}
