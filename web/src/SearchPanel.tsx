import { useEffect, useRef, useState } from 'react'
import { api } from './api'
import { friendlyError } from './errors'
import type { Conversation, Message } from './types'
import { Avatar } from './components/Avatar'
import { formatClock, formatDay } from './util'

interface Props {
  conversation: Conversation
  meId: string
  onClose: () => void
  onJump: (msg: Message) => void
}

type Filter = 'all' | 'text' | 'file' | 'meeting'

function messagePreview(m: Message): string {
  if (m.kind === 'file') return `[文件] ${m.content?.file?.name || ''}`
  if (m.kind === 'meeting') return `[会议] ${m.content?.title || ''}`
  if (m.kind === 'system') return m.content?.text || ''
  return m.content?.text || ''
}

function kindLabel(kind: string) {
  return kind === 'file' ? '文件' : kind === 'meeting' ? '会议' : kind === 'system' ? '系统' : '文本'
}

export function SearchPanel({ conversation, meId, onClose, onJump }: Props) {
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<Filter>('all')
  const [results, setResults] = useState<Message[]>([])
  const [loading, setLoading] = useState(false)
  const [searched, setSearched] = useState(false)
  const [searchError, setSearchError] = useState('')
  const [retryTick, setRetryTick] = useState(0)
  const seqRef = useRef(0)

  useEffect(() => {
    const q = query.trim()
    if (!q) {
      setResults([])
      setSearched(false)
      setLoading(false)
      setSearchError('')
      return
    }
    const seq = ++seqRef.current
    setLoading(true)
    setSearchError('')
    const timer = window.setTimeout(() => {
      api
        .searchMessages(conversation.id, q, filter === 'all' ? undefined : filter)
        .then((list) => {
          if (seq === seqRef.current) {
            setResults(list)
            setSearched(true)
            setSearchError('')
          }
        })
        .catch((err) => {
          if (seq === seqRef.current) {
            setResults([])
            setSearched(true)
            setSearchError(friendlyError(err, '搜索暂时不可用，请稍后重试'))
          }
        })
        .finally(() => {
          if (seq === seqRef.current) setLoading(false)
        })
    }, 220)
    return () => window.clearTimeout(timer)
  }, [query, filter, conversation.id, retryTick])

  const title =
    conversation.type === 'group'
      ? conversation.name || '群聊'
      : conversation.members.find((m) => m.id !== meId)?.display_name || '当前会话'

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="search-panel" onClick={(e) => e.stopPropagation()}>
        <div className="search-panel-head">
          <div className="search-input-wrap">
            <span className="search-icon">🔍</span>
            <input
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={`在「${title}」中搜索消息、文件、会议、发送人`}
              onKeyDown={(e) => {
                if (e.key === 'Escape') onClose()
              }}
            />
            {query && (
              <button className="icon-btn" title="清空" onClick={() => setQuery('')}>
                ×
              </button>
            )}
          </div>
          <button className="btn btn-ghost btn-sm" onClick={onClose}>
            关闭
          </button>
        </div>
        <div className="search-tabs">
          {(
            [
              ['all', '全部'],
              ['text', '文本'],
              ['file', '文件'],
              ['meeting', '会议'],
            ] as [Filter, string][]
          ).map(([k, label]) => (
            <button key={k} className={filter === k ? 'active' : ''} onClick={() => setFilter(k)}>
              {label}
            </button>
          ))}
          {searched && !loading && <span className="search-count">{results.length} 条结果</span>}
        </div>
        <div className="search-results">
          {loading && <div className="empty-small">搜索中…</div>}
          {!loading && !query.trim() && (
            <div className="search-placeholder">
              输入关键词即可在当前会话中快速查找：消息文本、文件名称、会议标题、发送人姓名/用户名。点击结果可跳转到对应消息。
            </div>
          )}
          {!loading && query.trim() && searchError && (
            <div className="search-placeholder">
              {searchError}
              <button type="button" className="link-btn" onClick={() => setRetryTick((n) => n + 1)}>
                重试
              </button>
            </div>
          )}
          {!loading && query.trim() && !searchError && searched && results.length === 0 && (
            <div className="search-placeholder">没有找到匹配「{query.trim()}」的记录</div>
          )}
          {!loading &&
            results.map((m) => (
              <button key={m.id} className="search-result" onClick={() => onJump(m)}>
                <Avatar name={m.sender?.display_name || '系统'} color={m.sender?.avatar_color || '#8a94a6'} size={32} />
                <div className="search-result-body">
                  <div className="search-result-top">
                    <span className="search-result-sender">{m.sender?.display_name || '系统'}</span>
                    <span className="search-kind-tag">{kindLabel(m.kind)}</span>
                    <span className="search-result-time">
                      {formatDay(m.created_at)} {formatClock(m.created_at)}
                    </span>
                  </div>
                  <div className="search-result-text">{messagePreview(m)}</div>
                </div>
              </button>
            ))}
        </div>
      </div>
    </div>
  )
}
