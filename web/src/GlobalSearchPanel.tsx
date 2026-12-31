import { useEffect, useRef, useState } from 'react'
import { api } from './api'
import { friendlyError } from './errors'
import type {
  DocNodeSummary,
  GlobalSearchSection,
  GlobalSearchType,
  SearchDepartment,
  SearchGroup,
  SearchPerson,
} from './types'
import { Avatar } from './components/Avatar'

interface Props {
  query: string
  onOpenPerson: (userId: string) => void
  onOpenGroup: (conversationId: string) => void
  onOpenDepartment: (deptId: string) => void
  onOpenDoc: (docId: string) => void
}

interface SearchSections {
  people: GlobalSearchSection<SearchPerson>
  groups: GlobalSearchSection<SearchGroup>
  departments: GlobalSearchSection<SearchDepartment>
  docs: GlobalSearchSection<DocNodeSummary>
}

function emptySection<T>(): GlobalSearchSection<T> {
  return { items: [], total: 0, has_more: false, next_offset: 0 }
}

function emptySections(): SearchSections {
  return {
    people: emptySection<SearchPerson>(),
    groups: emptySection<SearchGroup>(),
    departments: emptySection<SearchDepartment>(),
    docs: emptySection<DocNodeSummary>(),
  }
}

function normalizeSection<T>(section: GlobalSearchSection<T> | undefined | null): GlobalSearchSection<T> {
  return {
    items: Array.isArray(section?.items) ? section.items : [],
    total: section?.total || 0,
    has_more: !!section?.has_more,
    next_offset: section?.next_offset || 0,
  }
}

const SECTION_ORDER: { key: GlobalSearchType; title: string; icon: string }[] = [
  { key: 'people', title: '人员', icon: '👤' },
  { key: 'groups', title: '群聊', icon: '💬' },
  { key: 'departments', title: '组织层级', icon: '🏢' },
  { key: 'docs', title: '文档', icon: '📄' },
]

const ROLE_LABEL: Record<string, string> = { owner: '所有者', admin: '管理员', member: '成员' }

export function GlobalSearchPanel({ query, onOpenPerson, onOpenGroup, onOpenDepartment, onOpenDoc }: Props) {
  const [sections, setSections] = useState<SearchSections>(emptySections)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [loadingMore, setLoadingMore] = useState<GlobalSearchType | null>(null)
  const [moreError, setMoreError] = useState('')
  const [retryTick, setRetryTick] = useState(0)
  const seqRef = useRef(0)

  useEffect(() => {
    const q = query.trim()
    const seq = ++seqRef.current
    setLoadingMore(null)
    setMoreError('')
    if (!q) {
      setSections(emptySections())
      setLoading(false)
      setError('')
      return
    }
    setSections(emptySections())
    setLoading(true)
    setError('')
    const timer = window.setTimeout(() => {
      api
        .globalSearch(q, 5)
        .then((res) => {
          if (seq !== seqRef.current) return
          setSections({
            people: normalizeSection(res.people),
            groups: normalizeSection(res.groups),
            departments: normalizeSection(res.departments),
            docs: normalizeSection(res.docs),
          })
        })
        .catch((err) => {
          if (seq !== seqRef.current) return
          setError(friendlyError(err, '搜索失败，请稍后重试'))
        })
        .finally(() => {
          if (seq === seqRef.current) setLoading(false)
        })
    }, 220)
    return () => window.clearTimeout(timer)
  }, [query, retryTick])

  async function loadMore(type: GlobalSearchType) {
    const q = query.trim()
    if (!q || loadingMore) return
    const current = sections[type]
    if (!current.has_more) return
    const seq = seqRef.current
    setLoadingMore(type)
    setMoreError('')
    try {
      const res = await api.globalSearchMore<{ id: string }>(q, type, current.next_offset, 5)
      if (seq !== seqRef.current) return
      setSections((prev) => {
        const old = prev[type]
        const seen = new Set(old.items.map((it) => it.id))
        const nextItems = (Array.isArray(res.items) ? res.items : []).filter((it) => !seen.has(it.id))
        return {
          ...prev,
          [type]: {
            items: [...old.items, ...nextItems] as SearchSections[typeof type]['items'],
            total: res.total,
            has_more: res.has_more,
            next_offset: res.next_offset,
          },
        }
      })
    } catch (err) {
      if (seq === seqRef.current) setMoreError(friendlyError(err, '加载失败，请稍后重试'))
    } finally {
      if (seq === seqRef.current) setLoadingMore(null)
    }
  }

  if (loading) {
    return (
      <div className="global-search-results">
        <div className="global-search-state">正在搜索…</div>
      </div>
    )
  }
  if (error) {
    return (
      <div className="global-search-results">
        <div className="global-search-state error">
          {error}
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setRetryTick((n) => n + 1)}>
            重试
          </button>
        </div>
      </div>
    )
  }
  const visible = SECTION_ORDER.filter(({ key }) => sections[key].total > 0 || sections[key].items.length > 0)
  if (visible.length === 0) {
    return (
      <div className="global-search-results">
        <div className="global-search-state">没有找到「{query.trim()}」相关内容</div>
      </div>
    )
  }

  function renderItem(type: GlobalSearchType, item: SearchPerson | SearchGroup | SearchDepartment | DocNodeSummary) {
    if (type === 'people') {
      const p = item as SearchPerson
      const detail = [p.title, (p.department_paths || []).join(' / ')].filter(Boolean).join(' · ') || ROLE_LABEL[p.role] || '成员'
      return (
        <button type="button" key={p.id} className="global-search-item" onClick={() => onOpenPerson(p.id)}>
          <Avatar name={p.display_name} color={p.avatar_color || '#8a94a6'} size={32} />
          <div className="global-search-main">
            <div className="global-search-title">
              {p.display_name}
              <span className="global-search-username">@{p.username}</span>
            </div>
            <div className="global-search-sub">{detail}</div>
          </div>
        </button>
      )
    }
    if (type === 'groups') {
      const g = item as SearchGroup
      return (
        <button type="button" key={g.id} className="global-search-item" onClick={() => onOpenGroup(g.id)}>
          <Avatar name={g.name || '群聊'} color="#7f8ba3" size={32} />
          <div className="global-search-main">
            <div className="global-search-title">{g.name || '群聊'}</div>
            <div className="global-search-sub">群聊 · {g.member_count} 位成员</div>
          </div>
        </button>
      )
    }
    if (type === 'departments') {
      const d = item as SearchDepartment
      const parentPath = (d.path_names || []).slice(0, -1).join(' / ')
      const detail = `${parentPath ? `${parentPath} · ` : ''}${d.subtree_member_count} 人`
      return (
        <button type="button" key={d.id} className="global-search-item" onClick={() => onOpenDepartment(d.id)}>
          <span className="global-search-icon">🗂</span>
          <div className="global-search-main">
            <div className="global-search-title">{d.name}</div>
            <div className="global-search-sub">{detail}</div>
          </div>
        </button>
      )
    }
    const doc = item as DocNodeSummary
    return (
      <button type="button" key={doc.id} className="global-search-item" onClick={() => onOpenDoc(doc.id)}>
        <span className="global-search-icon">{doc.type === 'sheet' ? '📊' : '📄'}</span>
        <div className="global-search-main">
          <div className="global-search-title">{doc.title || '未命名文档'}</div>
          <div className="global-search-sub clamp">
            {doc.space_name}
            {doc.snippet ? ` · ${doc.snippet}` : ''}
          </div>
        </div>
      </button>
    )
  }

  return (
    <div className="global-search-results">
      {visible.map(({ key, title, icon }) => {
        const section = sections[key]
        const remaining = Math.max(0, section.total - section.items.length)
        return (
          <section key={key} className="global-search-section" data-section={key}>
            <div className="global-search-section-head">
              <span className="global-search-section-icon">{icon}</span>
              <span>{title}</span>
              <span className="global-search-count">{section.total}</span>
            </div>
            <div className="global-search-list">
              {section.items.map((item) => renderItem(key, item as SearchPerson | SearchGroup | SearchDepartment | DocNodeSummary))}
            </div>
            {section.has_more && (
              <button
                type="button"
                className="global-search-more"
                disabled={loadingMore === key}
                onClick={() => void loadMore(key)}
              >
                {loadingMore === key ? '加载中…' : `继续加载${remaining > 0 ? `（剩余 ${remaining} 条）` : ''}`}
              </button>
            )}
          </section>
        )
      })}
      {moreError && <div className="global-search-state error">{moreError}</div>}
    </div>
  )
}
