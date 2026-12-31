import { useEffect, useMemo, useRef, useState } from 'react'
import { usePersistentState } from './persist'
import { api, ApiError } from './api'
import { friendlyError } from './errors'
import { realtime } from './realtime'
import type {
  Department,
  DocNode,
  DocNodeDetail,
  DocNodeSummary,
  DocOrgPermission,
  DocSpace,
  DocSpaceMember,
  DocsOverview,
  OrgMember,
  User,
} from './types'
import { Avatar } from './components/Avatar'
import { RichText } from './richtext'
import { MarkdownEditor } from './MarkdownEditor'
import { MeetingTodoPanel } from './MeetingTodoPanel'
import { SheetEditor } from './SheetEditor'
import { ContextMenu, type ContextMenuItem } from './ContextMenu'
import { DocPermissionPanel } from './DocPermissionPanel'
import { departmentPathMap, flattenDepartments } from './deptUtil'
import { formatDay } from './util'

interface Props {
  me: User
  orgMembers: OrgMember[]
  departments: Department[]
  notify: (msg: string) => void
  storageKey: string
  initialDocId?: string | null
  onDocChange?: (docId: string | null) => void
  onOpenProfile?: (userId: string) => void
}

interface LocalDraft {
  title: string
  content: string
  savedAt: number
}

const DRAFT_PREFIX = 'etone_doc_draft:'

function readLocalDraft(docId: string): LocalDraft | null {
  try {
    const raw = window.localStorage.getItem(DRAFT_PREFIX + docId)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<LocalDraft>
    if (typeof parsed.title !== 'string' || typeof parsed.content !== 'string') return null
    return {
      title: parsed.title,
      content: parsed.content,
      savedAt: typeof parsed.savedAt === 'number' ? parsed.savedAt : Date.now(),
    }
  } catch {
    return null
  }
}

function writeLocalDraft(docId: string, title: string, content: string): number | null {
  const savedAt = Date.now()
  try {
    window.localStorage.setItem(DRAFT_PREFIX + docId, JSON.stringify({ title, content, savedAt }))
    return savedAt
  } catch {
    return null
  }
}

function removeLocalDraft(docId: string) {
  try {
    window.localStorage.removeItem(DRAFT_PREFIX + docId)
  } catch {
    // ignore storage errors
  }
}

function formatClock(ts: number): string {
  return new Date(ts).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

const SPACE_ROLE_LABELS: Record<string, string> = {
  owner: '所有者',
  admin: '管理员',
  editor: '可编辑',
  viewer: '可查看',
}
const NODE_ROLE_LABELS: Record<string, string> = {
  owner: '所有者',
  editor: '可编辑',
  viewer: '可查看',
}

type NodeModalState = { type: 'doc' | 'folder' | 'sheet'; parentId: string | null; title: string } | null
type SaveState = 'saved' | 'dirty' | 'saving' | 'error'

function nodeIcon(type: string): string {
  return type === 'folder' ? '📁' : type === 'sheet' ? '▦' : '📄'
}

interface FolderOption {
  id: string
  path: string
}

function flattenFolders(nodes: DocNode[], prefix = ''): FolderOption[] {
  const out: FolderOption[] = []
  for (const n of nodes) {
    if (n.type !== 'folder') continue
    const path = prefix ? `${prefix} / ${n.title}` : n.title
    out.push({ id: n.id, path })
    if (n.children) out.push(...flattenFolders(n.children, path))
  }
  return out
}

function collectSubtreeIds(nodes: DocNode[], targetId: string): string[] {
  const find = (list: DocNode[]): DocNode | null => {
    for (const n of list) {
      if (n.id === targetId) return n
      if (n.children) {
        const r = find(n.children)
        if (r) return r
      }
    }
    return null
  }
  const root = find(nodes)
  if (!root) return []
  const ids: string[] = []
  const walk = (n: DocNode) => {
    ids.push(n.id)
    for (const c of n.children || []) walk(c)
  }
  walk(root)
  return ids
}

export function DocsView({ me, orgMembers, departments, notify, storageKey, initialDocId, onDocChange, onOpenProfile }: Props) {
  const [overview, setOverview] = useState<DocsOverview | null>(null)
  const [loading, setLoading] = useState(true)
  const [overviewError, setOverviewError] = useState('')
  const [activeSpaceId, setActiveSpaceId] = usePersistentState<string | null>(`docs_space:${storageKey}`, null)
  const [tree, setTree] = useState<DocNode[]>([])
  const [treeLoading, setTreeLoading] = useState(false)
  const [treeError, setTreeError] = useState('')
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [spaceMembers, setSpaceMembers] = useState<DocSpaceMember[]>([])
  const [spaceMembersError, setSpaceMembersError] = useState('')

  const [searchQuery, setSearchQuery] = usePersistentState<string>(`docs_search:${storageKey}`, '')
  const [searchResults, setSearchResults] = useState<DocNodeSummary[]>([])
  const [searching, setSearching] = useState(false)
  const [searchError, setSearchError] = useState('')

  const [selectedDocId, setSelectedDocId] = useState<string | null>(null)
  const [doc, setDoc] = useState<DocNodeDetail | null>(null)
  const [docLoading, setDocLoading] = useState(false)
  const [docError, setDocError] = useState('')
  const [docErrorKind, setDocErrorKind] = useState<'forbidden' | 'not_found' | 'error'>('error')
  const [draftTitle, setDraftTitle] = useState('')
  const [draftContent, setDraftContent] = useState('')
  const [dirty, setDirty] = useState(false)
  const [editVersion, setEditVersion] = useState(0)
  const [saveState, setSaveState] = useState<SaveState>('saved')
  const [pendingDraft, setPendingDraft] = useState<LocalDraft | null>(null)
  const [draftSavedAt, setDraftSavedAt] = useState<number | null>(null)
  const [editorKey, setEditorKey] = useState(0)
  const [exportOpen, setExportOpen] = useState(false)
  const [exportBusy, setExportBusy] = useState(false)
  const [permFolder, setPermFolder] = useState<DocNodeDetail | null>(null)
  const [permFolderLoading, setPermFolderLoading] = useState(false)
  const [permFolderError, setPermFolderError] = useState('')
  const [spaceOrgPerms, setSpaceOrgPerms] = useState<DocOrgPermission[]>([])
  const [spaceOrgDept, setSpaceOrgDept] = useState('')
  const [spaceOrgRole, setSpaceOrgRole] = useState('viewer')
  const [spaceOrgBusy, setSpaceOrgBusy] = useState(false)
  const versionRef = useRef(0)
  const dirtyRef = useRef(false)
  dirtyRef.current = dirty
  const selectedDocRef = useRef<string | null>(null)
  selectedDocRef.current = selectedDocId
  const initialDocRef = useRef<string | null | undefined>(undefined)
  const savedTitleRef = useRef('')
  const savedContentRef = useRef('')
  const draftTitleRef = useRef('')
  draftTitleRef.current = draftTitle
  const draftContentRef = useRef('')
  draftContentRef.current = draftContent
  const docRef = useRef<DocNodeDetail | null>(null)
  docRef.current = doc
  const savingRef = useRef(false)
  const saveNowRef = useRef<() => void>(() => {})
  const exportWrapRef = useRef<HTMLDivElement | null>(null)

  const [showNewSpace, setShowNewSpace] = useState(false)
  const [spaceName, setSpaceName] = useState('')
  const [spaceDesc, setSpaceDesc] = useState('')
  const [spaceBusy, setSpaceBusy] = useState(false)
  const [nodeModal, setNodeModal] = useState<NodeModalState>(null)
  const [nodeBusy, setNodeBusy] = useState(false)
  const [rightPanelOpen, setRightPanelOpen] = useState(false)
  const [treeMenu, setTreeMenu] = useState<{ x: number; y: number; node: DocNode } | null>(null)
  const [renameNode, setRenameNode] = useState<{ id: string; title: string } | null>(null)
  const [moveNode, setMoveNode] = useState<{ node: DocNode; targetId: string } | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; title: string; type: string; count: number } | null>(null)
  const [opBusy, setOpBusy] = useState(false)

  const [memberUser, setMemberUser] = useState('')
  const [memberRole, setMemberRole] = useState('viewer')

  const activeSpace: DocSpace | null = overview?.spaces.find((s) => s.id === activeSpaceId) || null
  const canWriteSpace = !!activeSpace && ['owner', 'admin', 'editor'].includes(activeSpace.role || '')
  const canManageSpace = !!activeSpace && ['owner', 'admin'].includes(activeSpace.role || '')
  const deptOptions = useMemo(() => flattenDepartments(departments), [departments])
  const deptPath = useMemo(() => departmentPathMap(deptOptions), [deptOptions])
  const spaceOrgCandidates = deptOptions.filter((d) => !spaceOrgPerms.some((p) => p.department_id === d.id))

  async function loadOverview(keepSelection = true) {
    try {
      const ov = await api.docsOverview()
      setOverview(ov)
      setOverviewError('')
      if (!keepSelection) {
        setActiveSpaceId(null)
        setTree([])
        setSelectedDocId(null)
        setDoc(null)
      } else if (activeSpaceId && !ov.spaces.some((s) => s.id === activeSpaceId)) {
        setActiveSpaceId(null)
        setTree([])
      }
      return ov
    } catch (err) {
      const msg = friendlyError(err, '文档加载失败，请稍后重试')
      setOverviewError(msg)
      if (!overview) notify(msg)
      return null
    } finally {
      setLoading(false)
    }
  }

  async function loadTree(spaceId: string) {
    setTreeLoading(true)
    setTreeError('')
    try {
      const res = await api.getDocSpaceTree(spaceId)
      setTree(res.nodes || [])
      const folderIds = new Set<string>()
      const collect = (nodes: DocNode[]) => {
        for (const n of nodes) {
          if (n.type === 'folder') folderIds.add(n.id)
          if (n.children) collect(n.children)
        }
      }
      collect(res.nodes || [])
      setExpanded(folderIds)
    } catch (err) {
      const msg =
        err instanceof ApiError && err.status === 403
          ? '你没有权限查看这个空间'
          : friendlyError(err, '目录加载失败，请稍后重试')
      setTreeError(msg)
      setTree([])
    } finally {
      setTreeLoading(false)
    }
  }

  async function loadSpaceMembers(spaceId: string) {
    try {
      const [list, orgList] = await Promise.all([
        api.listDocSpaceMembers(spaceId),
        api.listDocSpaceOrgPermissions(spaceId).catch(() => []),
      ])
      setSpaceMembers(list)
      setSpaceOrgPerms(orgList || [])
      setSpaceMembersError('')
    } catch (err) {
      setSpaceMembers([])
      setSpaceOrgPerms([])
      setSpaceMembersError(
        err instanceof ApiError && err.status === 403
          ? '你没有权限查看该空间成员'
          : friendlyError(err, '空间成员加载失败，请稍后重试'),
      )
    }
  }

  async function openSpace(spaceId: string) {
    persistCurrentDraft()
    setActiveSpaceId(spaceId)
    setSelectedDocId(null)
    selectedDocRef.current = null
    onDocChange?.(null)
    setDoc(null)
    setDocError('')
    setTreeError('')
    setDirty(false)
    setDraftSavedAt(null)
    setPendingDraft(null)
    setPermFolder(null)
    setPermFolderError('')
    setRightPanelOpen(false)
    setExportOpen(false)
    await Promise.all([loadTree(spaceId), loadSpaceMembers(spaceId)])
  }

  function applyDocOpenError(err: unknown) {
    setDoc(null)
    setDirty(false)
    const status = err instanceof ApiError ? err.status : 0
    if (status === 403) {
      setDocErrorKind('forbidden')
      setDocError('你没有权限查看这篇文档。如需查看，请联系文档所有者或管理员为你开通权限。')
    } else if (status === 404) {
      setDocErrorKind('not_found')
      setDocError('这篇文档不存在，可能已被删除或链接已失效。')
    } else {
      setDocErrorKind('error')
      setDocError(friendlyError(err, '暂时无法打开文档，请稍后重试。'))
    }
  }

  function persistDraftFor(docId: string) {
    const cur = docRef.current
    if (!cur || cur.id !== docId || !cur.can_edit) return
    const title = draftTitleRef.current
    const content = draftContentRef.current
    if (title === savedTitleRef.current && content === savedContentRef.current) {
      removeLocalDraft(docId)
      setDraftSavedAt(null)
      return
    }
    const savedAt = writeLocalDraft(docId, title, content)
    if (savedAt) setDraftSavedAt(savedAt)
  }

  function persistCurrentDraft() {
    const cur = docRef.current
    if (cur && cur.can_edit && dirtyRef.current) persistDraftFor(cur.id)
  }

  async function openDoc(docId: string) {
    persistCurrentDraft()
    setSelectedDocId(docId)
    selectedDocRef.current = docId
    onDocChange?.(docId)
    setDocLoading(true)
    setDocError('')
    setDirty(false)
    setPendingDraft(null)
    setDraftSavedAt(null)
    setEditorKey(0)
    setExportOpen(false)
    setPermFolder(null)
    setPermFolderError('')
    setRightPanelOpen(false)
    setSaveState('saved')
    try {
      const d = await api.getDocNode(docId)
      setDoc(d)
      setDraftTitle(d.title)
      setDraftContent(d.content || '')
      savedTitleRef.current = d.title
      savedContentRef.current = d.content || ''
      draftTitleRef.current = d.title
      draftContentRef.current = d.content || ''
      versionRef.current = 0
      setEditVersion(0)
      const local = readLocalDraft(docId)
      if (local && (local.title !== d.title || local.content !== (d.content || ''))) {
        setPendingDraft(local)
      } else if (local) {
        removeLocalDraft(docId)
      }
      const ov = await api.docsOverview()
      setOverview(ov)
      const sp = ov.spaces.find((s) => s.id === d.space_id)
      if (sp && d.space_id !== activeSpaceId) {
        setActiveSpaceId(d.space_id)
        await loadTree(d.space_id)
        await loadSpaceMembers(d.space_id)
      } else if (sp && tree.length === 0) {
        await loadTree(d.space_id)
        await loadSpaceMembers(d.space_id)
      }
    } catch (err) {
      applyDocOpenError(err)
    } finally {
      setDocLoading(false)
    }
  }

  function backToDocsHome() {
    persistCurrentDraft()
    setSelectedDocId(null)
    selectedDocRef.current = null
    onDocChange?.(null)
    setDoc(null)
    setDocError('')
    setDirty(false)
    setPendingDraft(null)
    setDraftSavedAt(null)
    setExportOpen(false)
    setPermFolder(null)
    setPermFolderError('')
  }

  function retryOpenDoc() {
    if (selectedDocId) void openDoc(selectedDocId)
  }

  function restoreDraft() {
    const cur = docRef.current
    if (!pendingDraft || !cur || !cur.can_edit) return
    setDraftTitle(pendingDraft.title)
    setDraftContent(pendingDraft.content)
    draftTitleRef.current = pendingDraft.title
    draftContentRef.current = pendingDraft.content
    setPendingDraft(null)
    versionRef.current++
    setEditVersion(versionRef.current)
    setDirty(true)
    setSaveState('dirty')
    setDraftSavedAt(pendingDraft.savedAt)
    setEditorKey((k) => k + 1)
    notify('已恢复未正式保存的草稿，确认后请按 Ctrl+S 或点击保存')
  }

  function discardDraft() {
    const cur = docRef.current
    if (!cur) return
    removeLocalDraft(cur.id)
    setPendingDraft(null)
    setDraftSavedAt(null)
    notify('已放弃本地草稿')
  }

  async function exportDoc(format: 'md' | 'docx' | 'pdf' | 'csv') {
    const cur = docRef.current
    if (!cur || exportBusy) return
    setExportOpen(false)
    setExportBusy(true)
    try {
      if (dirtyRef.current) {
        const ok = await saveNow()
        if (!ok) return
      }
      const blob = await api.exportDocNode(cur.id, format)
      const base = (draftTitleRef.current.trim() || cur.title || '文档').replace(/[\\/:*?"<>|]/g, '_')
      const ext = format
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `${base}.${ext}`
      document.body.appendChild(a)
      a.click()
      a.remove()
      window.setTimeout(() => URL.revokeObjectURL(url), 1500)
      notify(`已导出 ${ext.toUpperCase()} 文件`)
    } catch (err) {
      notify(friendlyError(err, '导出失败，请稍后重试'))
    } finally {
      setExportBusy(false)
    }
  }

  useEffect(() => {
    void (async () => {
      const ov = await loadOverview()
      const sid = activeSpaceId
      if (sid && ov?.spaces.some((s) => s.id === sid)) {
        await Promise.all([loadTree(sid), loadSpaceMembers(sid)])
      }
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    const target = initialDocId || null
    if (initialDocRef.current === target) return
    initialDocRef.current = target
    if (!target) return
    if (selectedDocRef.current !== target) void openDoc(target)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialDocId])

  useEffect(() => {
    if (!searchQuery.trim()) {
      setSearchResults([])
      setSearchError('')
      setSearching(false)
      return
    }
    setSearching(true)
    setSearchError('')
    const timer = window.setTimeout(() => {
      api
        .searchDocs(searchQuery.trim())
        .then((res) => {
          setSearchResults(res || [])
          setSearchError('')
        })
        .catch((err) => {
          setSearchResults([])
          setSearchError(friendlyError(err, '搜索暂时不可用，请稍后重试'))
        })
        .finally(() => setSearching(false))
    }, 250)
    return () => window.clearTimeout(timer)
  }, [searchQuery])

  useEffect(() => {
    const off = realtime.addListener((ev) => {
      if (ev.type !== 'docs.changed') return
      const d = ev.data || {}
      void loadOverview()
      if (activeSpaceId && (d.space_id === activeSpaceId || d.action === 'members_changed')) {
        void loadTree(activeSpaceId)
        void loadSpaceMembers(activeSpaceId)
      }
      if (selectedDocRef.current && d.node_id === selectedDocRef.current && !dirtyRef.current) {
        const viewingId = selectedDocRef.current
        api
          .getDocNode(viewingId)
          .then((fresh) => {
            setDoc((prev) => {
              if (!prev || prev.id !== fresh.id) return prev
              savedTitleRef.current = fresh.title
              savedContentRef.current = fresh.content || ''
              setDraftTitle(fresh.title)
              setDraftContent(fresh.content || '')
              return fresh
            })
          })
          .catch((err) => {
            if (selectedDocRef.current !== viewingId) return
            const status = err instanceof ApiError ? err.status : 0
            if (status === 403 || status === 404) applyDocOpenError(err)
          })
      }
    })
    return off
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeSpaceId])

  function markEdited(patch: { title?: string; content?: string }) {
    if (patch.title !== undefined) {
      setDraftTitle(patch.title)
      draftTitleRef.current = patch.title
    }
    if (patch.content !== undefined) {
      setDraftContent(patch.content)
      draftContentRef.current = patch.content
    }
    versionRef.current++
    setEditVersion(versionRef.current)
    const nextTitle = patch.title !== undefined ? patch.title : draftTitleRef.current
    const nextContent = patch.content !== undefined ? patch.content : draftContentRef.current
    if (nextTitle === savedTitleRef.current && nextContent === savedContentRef.current) {
      setDirty(false)
      setSaveState('saved')
      setDraftSavedAt(null)
      if (docRef.current) removeLocalDraft(docRef.current.id)
    } else {
      setDirty(true)
      setSaveState('dirty')
    }
  }

  async function saveNow(): Promise<boolean> {
    const currentDoc = docRef.current
    if (!currentDoc || !currentDoc.can_edit) return false
    if (savingRef.current) return false
    const titleRaw = draftTitleRef.current
    const content = draftContentRef.current
    const title = titleRaw.trim() || currentDoc.title
    if (title === savedTitleRef.current && content === savedContentRef.current) {
      setDirty(false)
      setSaveState('saved')
      setDraftSavedAt(null)
      removeLocalDraft(currentDoc.id)
      notify('当前内容已保存，没有新的更改')
      return true
    }
    savingRef.current = true
    const versionAtStart = versionRef.current
    setSaveState('saving')
    try {
      const updated = await api.updateDocNode(currentDoc.id, { title, content })
      if (docRef.current?.id !== currentDoc.id) {
        const draft = readLocalDraft(currentDoc.id)
        if (draft && draft.content === content) removeLocalDraft(currentDoc.id)
        return true
      }
      savedTitleRef.current = updated.title
      savedContentRef.current = updated.content || content
      setDoc((prev) =>
        prev && prev.id === currentDoc.id
          ? {
              ...prev,
              title: updated.title,
              content: updated.content || content,
              updated_at: updated.updated_at,
            }
          : prev,
      )
      if (versionRef.current === versionAtStart) {
        setDirty(false)
        setSaveState('saved')
        setDraftSavedAt(null)
        removeLocalDraft(currentDoc.id)
      } else {
        setSaveState('dirty')
      }
      if (activeSpaceId) void loadTree(activeSpaceId)
      void loadOverview()
      notify('文档已保存')
      return true
    } catch (err) {
      setSaveState('error')
      notify(friendlyError(err, '保存文档失败，请稍后重试'))
      return false
    } finally {
      savingRef.current = false
    }
  }
  saveNowRef.current = () => {
    void saveNow()
  }

  // Drafts are persisted locally at intervals so a crash never loses work.
  // They are independent from the formal save action (button / Ctrl+S).
  useEffect(() => {
    if (!doc || !doc.can_edit || !dirty) return
    const docId = doc.id
    const first = window.setTimeout(() => persistDraftFor(docId), 900)
    const timer = window.setInterval(() => persistDraftFor(docId), 4000)
    return () => {
      window.clearTimeout(first)
      window.clearInterval(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dirty, doc?.id, doc?.can_edit])

  useEffect(() => {
    const flush = () => persistCurrentDraft()
    window.addEventListener('pagehide', flush)
    window.addEventListener('beforeunload', flush)
    return () => {
      window.removeEventListener('pagehide', flush)
      window.removeEventListener('beforeunload', flush)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Ctrl+S / Cmd+S saves the current document instead of the browser page.
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return
      if (e.key.toLowerCase() !== 's') return
      const cur = docRef.current
      if (!cur) return
      e.preventDefault()
      e.stopPropagation()
      if (!cur.can_edit) {
        notify('当前文档为只读，无法保存')
        return
      }
      saveNowRef.current()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (!exportOpen) return
    function onDown(e: MouseEvent) {
      if (exportWrapRef.current && !exportWrapRef.current.contains(e.target as Node)) {
        setExportOpen(false)
      }
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [exportOpen])

  async function createSpace() {
    if (!spaceName.trim() || spaceBusy) return
    setSpaceBusy(true)
    try {
      const sp = await api.createDocSpace(spaceName.trim(), spaceDesc.trim())
      setShowNewSpace(false)
      setSpaceName('')
      setSpaceDesc('')
      await loadOverview()
      await openSpace(sp.id)
      notify('知识空间已创建')
    } catch (err) {
      notify(friendlyError(err, '创建空间失败'))
    } finally {
      setSpaceBusy(false)
    }
  }

  async function deleteSpace() {
    if (!activeSpace) return
    if (!window.confirm(`确定删除空间「${activeSpace.name}」及其中的所有文档？`)) return
    try {
      await api.deleteDocSpace(activeSpace.id)
      notify('空间已删除')
      setActiveSpaceId(null)
      setTree([])
      setSelectedDocId(null)
      selectedDocRef.current = null
      onDocChange?.(null)
      setDoc(null)
      await loadOverview(false)
    } catch (err) {
      notify(friendlyError(err, '删除空间失败'))
    }
  }

  async function createNode() {
    if (!nodeModal || !activeSpaceId || nodeBusy) return
    const title = nodeModal.title.trim()
    if (!title) return
    setNodeBusy(true)
    try {
      const created = await api.createDocNode(activeSpaceId, {
        type: nodeModal.type,
        parent_id: nodeModal.parentId,
        title,
        content: '',
      })
      const createdType = nodeModal.type
      setNodeModal(null)
      await loadTree(activeSpaceId)
      await loadOverview()
      if (createdType !== 'folder') await openDoc(created.id)
      notify(createdType === 'folder' ? '文件夹已创建' : createdType === 'sheet' ? '表格已创建' : '文档已创建')
    } catch (err) {
      notify(friendlyError(err, '创建失败，请稍后重试'))
    } finally {
      setNodeBusy(false)
    }
  }

  function requestDeleteNode(node: { id: string; title: string; type: string }) {
    const count = node.type === 'folder' ? Math.max(0, collectSubtreeIds(tree, node.id).length - 1) : 0
    setDeleteTarget({ id: node.id, title: node.title, type: node.type, count })
  }

  async function confirmDeleteNode() {
    if (!deleteTarget || opBusy) return
    setOpBusy(true)
    try {
      const removedIds = new Set(collectSubtreeIds(tree, deleteTarget.id))
      if (removedIds.size === 0) removedIds.add(deleteTarget.id)
      await api.deleteDocNode(deleteTarget.id)
      notify(deleteTarget.type === 'folder' ? '文件夹已删除' : '已删除')
      setDeleteTarget(null)
      if (selectedDocId && removedIds.has(selectedDocId)) {
        setSelectedDocId(null)
        selectedDocRef.current = null
        onDocChange?.(null)
        setDoc(null)
        setDirty(false)
      }
      if (activeSpaceId) await loadTree(activeSpaceId)
      await loadOverview()
    } catch (err) {
      notify(friendlyError(err, '删除失败，请稍后重试'))
    } finally {
      setOpBusy(false)
    }
  }

  async function renameNodeAction() {
    if (!renameNode || opBusy) return
    const title = renameNode.title.trim()
    if (!title) return
    setOpBusy(true)
    try {
      await api.updateDocNode(renameNode.id, { title })
      if (doc && doc.id === renameNode.id) {
        savedTitleRef.current = title
        draftTitleRef.current = title
        setDoc((prev) => (prev ? { ...prev, title } : prev))
        setDraftTitle(title)
      }
      setRenameNode(null)
      if (activeSpaceId) await loadTree(activeSpaceId)
      await loadOverview()
      notify('已重命名')
    } catch (err) {
      notify(friendlyError(err, '重命名失败，请稍后重试'))
    } finally {
      setOpBusy(false)
    }
  }

  async function copyNodeAction(node: DocNode) {
    if (opBusy) return
    setOpBusy(true)
    try {
      const created = await api.copyDocNode(node.id)
      if (activeSpaceId) await loadTree(activeSpaceId)
      await loadOverview()
      notify(`已创建副本「${created.title}」`)
      if (created.type !== 'folder') await openDoc(created.id)
    } catch (err) {
      notify(friendlyError(err, '复制失败，请稍后重试'))
    } finally {
      setOpBusy(false)
    }
  }

  async function moveNodeAction() {
    if (!moveNode || opBusy) return
    setOpBusy(true)
    try {
      await api.moveDocNode(moveNode.node.id, moveNode.targetId ? moveNode.targetId : null)
      const movedId = moveNode.node.id
      setMoveNode(null)
      if (activeSpaceId) await loadTree(activeSpaceId)
      await loadOverview()
      if (selectedDocId === movedId) await openDoc(movedId)
      notify('已移动')
    } catch (err) {
      notify(friendlyError(err, '移动失败，请稍后重试'))
    } finally {
      setOpBusy(false)
    }
  }

  function treeMenuItems(node: DocNode): ContextMenuItem[] {
    const canWrite = node.role === 'owner' || node.role === 'editor'
    const canDelete = node.role === 'owner'
    const items: ContextMenuItem[] = []
    if (node.type === 'folder' && canWrite) {
      items.push({ label: '新建文档', icon: '📄', onClick: () => setNodeModal({ type: 'doc', parentId: node.id, title: '' }) })
      items.push({ label: '新建表格', icon: '▦', onClick: () => setNodeModal({ type: 'sheet', parentId: node.id, title: '' }) })
      items.push({ label: '新建子文件夹', icon: '📁', onClick: () => setNodeModal({ type: 'folder', parentId: node.id, title: '' }) })
      items.push({ separator: true })
    }
    if (node.type !== 'folder') items.push({ label: '打开', icon: '↗', onClick: () => void openDoc(node.id) })
    else items.push({ label: '展开/收起', icon: '▸', onClick: () => setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(node.id)) next.delete(node.id)
      else next.add(node.id)
      return next
    }) })
    if (node.type === 'folder') {
      items.push({ label: '权限设置', icon: '🔐', onClick: () => void openFolderPermissions(node) })
    }
    items.push({
      label: '下载',
      icon: '⬇',
      onClick: () => {
        const a = document.createElement('a')
        a.href = api.docDownloadUrl(node.id)
        a.download = node.title
        document.body.appendChild(a)
        a.click()
        a.remove()
      },
    })
    if (canWrite) {
      items.push({ separator: true })
      items.push({ label: '重命名', icon: '✏️', onClick: () => setRenameNode({ id: node.id, title: node.title }) })
      items.push({ label: '创建副本', icon: '⧉', onClick: () => void copyNodeAction(node) })
      items.push({
        label: '移动到…',
        icon: '📂',
        onClick: () => {
          setMoveNode({ node, targetId: node.parent_id || '' })
          if (!expanded.has(node.id) && node.type === 'folder') {
            setExpanded((prev) => new Set(prev).add(node.id))
          }
        },
      })
    }
    if (canDelete) {
      items.push({ separator: true })
      items.push({ label: '删除', icon: '🗑', danger: true, onClick: () => requestDeleteNode(node) })
    }
    return items
  }

  async function openFolderPermissions(node: DocNode) {
    setRightPanelOpen(true)
    setPermFolder(null)
    setPermFolderError('')
    setPermFolderLoading(true)
    try {
      const d = await api.getDocNode(node.id)
      setPermFolder(d)
    } catch (err) {
      setPermFolderError(friendlyError(err, '文件夹权限加载失败，请稍后重试'))
    } finally {
      setPermFolderLoading(false)
    }
  }

  async function addSpaceOrgPermission() {
    if (!activeSpaceId || !spaceOrgDept || spaceOrgBusy) return
    setSpaceOrgBusy(true)
    try {
      await api.setDocSpaceOrgPermission(activeSpaceId, spaceOrgDept, spaceOrgRole)
      setSpaceOrgDept('')
      await loadSpaceMembers(activeSpaceId)
      await loadOverview()
      notify('组织权限已更新')
    } catch (err) {
      notify(friendlyError(err, '设置组织权限失败'))
    } finally {
      setSpaceOrgBusy(false)
    }
  }

  async function updateSpaceOrgPermission(departmentId: string, role: string) {
    if (!activeSpaceId || spaceOrgBusy) return
    setSpaceOrgBusy(true)
    try {
      await api.setDocSpaceOrgPermission(activeSpaceId, departmentId, role)
      await loadSpaceMembers(activeSpaceId)
      notify('组织权限已更新')
    } catch (err) {
      notify(friendlyError(err, '更新组织权限失败'))
      await loadSpaceMembers(activeSpaceId)
    } finally {
      setSpaceOrgBusy(false)
    }
  }

  async function removeSpaceOrgPermission(departmentId: string) {
    if (!activeSpaceId || spaceOrgBusy) return
    setSpaceOrgBusy(true)
    try {
      await api.deleteDocSpaceOrgPermission(activeSpaceId, departmentId)
      await loadSpaceMembers(activeSpaceId)
      await loadOverview()
      notify('已移除组织权限')
    } catch (err) {
      notify(friendlyError(err, '移除组织权限失败'))
    } finally {
      setSpaceOrgBusy(false)
    }
  }

  async function addSpaceMember() {
    if (!activeSpaceId || !memberUser) return
    try {
      await api.addDocSpaceMember(activeSpaceId, memberUser, memberRole)
      setMemberUser('')
      await loadSpaceMembers(activeSpaceId)
      await loadOverview()
      notify('已添加空间成员')
    } catch (err) {
      notify(friendlyError(err, '添加成员失败'))
    }
  }

  async function updateSpaceMember(userId: string, role: string) {
    if (!activeSpaceId) return
    try {
      await api.updateDocSpaceMember(activeSpaceId, userId, role)
      await loadSpaceMembers(activeSpaceId)
      notify('成员角色已更新')
    } catch (err) {
      notify(friendlyError(err, '更新角色失败'))
      await loadSpaceMembers(activeSpaceId)
    }
  }

  async function removeSpaceMember(userId: string) {
    if (!activeSpaceId) return
    try {
      await api.removeDocSpaceMember(activeSpaceId, userId)
      await loadSpaceMembers(activeSpaceId)
      await loadOverview()
      notify('已移除空间成员')
    } catch (err) {
      notify(friendlyError(err, '移除成员失败'))
    }
  }

  const mentionList = orgMembers.map((m) => ({ id: m.id, name: m.display_name }))
  const memberCandidates = orgMembers.filter((m) => !spaceMembers.some((sm) => sm.user_id === m.id))

  const saveLabel =
    saveState === 'saving'
      ? '正在保存…'
      : saveState === 'error'
        ? '保存失败（草稿已保留）'
        : dirty
          ? draftSavedAt
            ? `未保存 · 草稿已自动保存 ${formatClock(draftSavedAt)}`
            : '未保存 · 正在自动保存草稿…'
          : '已保存'
  const moveExcluded = moveNode ? new Set(collectSubtreeIds(tree, moveNode.node.id)) : new Set<string>()
  const moveFolders = flattenFolders(tree).filter((f) => !moveExcluded.has(f.id))

  return (
    <section className="docs-layout">
      <aside className="docs-sidebar">
        <header className="docs-sidebar-head">
          <div>
            <div className="docs-brand">文档</div>
            <div className="docs-brand-sub">知识空间 · 文档 · 表格 · 会议纪要</div>
          </div>
          <button className="btn btn-primary btn-sm" title="新建知识空间" onClick={() => setShowNewSpace(true)}>
            ＋ 空间
          </button>
        </header>
        <div className="docs-search">
          <input
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="搜索文档标题或内容…"
          />
        </div>
        <div className="docs-sidebar-scroll">
          {searchQuery.trim() ? (
            <div className="docs-section">
              <div className="docs-section-title">搜索结果 {searching ? '…' : `(${searchResults.length})`}</div>
              {searchError && <div className="docs-empty-note">{searchError}</div>}
              {searchResults.map((r) => (
                <button
                  key={r.id}
                  className={`docs-result-item${selectedDocId === r.id ? ' active' : ''}`}
                  onClick={() => void openDoc(r.id)}
                >
                  <span className="docs-result-title">
                    {nodeIcon(r.type)} {r.title}
                  </span>
                  <span className="docs-result-meta">
                    {r.space_name} · {NODE_ROLE_LABELS[r.role] || r.role}
                  </span>
                  {r.snippet && <span className="docs-result-snippet">{r.snippet}</span>}
                </button>
              ))}
              {!searching && !searchError && searchResults.length === 0 && (
                <div className="empty-small">没有找到相关文档</div>
              )}
            </div>
          ) : (
            <>
              <div className="docs-section">
                <div className="docs-section-title">知识空间</div>
                {loading && <div className="empty-small">正在加载…</div>}
                {!loading && overviewError && !overview && (
                  <div className="docs-empty-note">
                    {overviewError}
                    <button type="button" className="link-btn" onClick={() => void loadOverview()}>
                      重试
                    </button>
                  </div>
                )}
                {!loading && !overviewError && overview?.spaces.length === 0 && (
                  <div className="empty-small">还没有知识空间，点击右上角「＋ 空间」创建</div>
                )}
                {(overview?.spaces || []).map((sp) => (
                  <div key={sp.id} className="docs-space-wrap">
                    <button
                      className={`docs-space-item${activeSpaceId === sp.id ? ' active' : ''}`}
                      onClick={() => void openSpace(sp.id)}
                    >
                      <span className="docs-space-icon">{sp.kind === 'meeting' ? '🗂️' : '📚'}</span>
                      <span className="docs-space-info">
                        <span className="docs-space-name">{sp.name}</span>
                        <span className="docs-space-meta">
                          {SPACE_ROLE_LABELS[sp.role || ''] || sp.role} · {sp.doc_count} 项
                        </span>
                      </span>
                    </button>
                    {activeSpaceId === sp.id && (
                      <div className="docs-tree">
                        <div className="docs-tree-actions">
                          {canWriteSpace && (
                            <>
                              <button
                                className="docs-mini-btn"
                                onClick={() => setNodeModal({ type: 'doc', parentId: null, title: '' })}
                              >
                                ＋ 文档
                              </button>
                              <button
                                className="docs-mini-btn"
                                onClick={() => setNodeModal({ type: 'sheet', parentId: null, title: '' })}
                              >
                                ＋ 表格
                              </button>
                              <button
                                className="docs-mini-btn"
                                onClick={() => setNodeModal({ type: 'folder', parentId: null, title: '' })}
                              >
                                ＋ 文件夹
                              </button>
                            </>
                          )}
                        </div>
                        {treeLoading && <div className="empty-small">正在加载目录…</div>}
                        {!treeLoading && treeError && (
                          <div className="docs-empty-note">
                            {treeError}
                            <button type="button" className="link-btn" onClick={() => void loadTree(activeSpaceId!)}>
                              重试
                            </button>
                          </div>
                        )}
                        {!treeLoading && !treeError && tree.length === 0 && (
                          <div className="empty-small">空间里还没有内容</div>
                        )}
                        <TreeNodes
                          nodes={tree}
                          depth={0}
                          activeDocId={selectedDocId}
                          expanded={expanded}
                          onToggle={(id) =>
                            setExpanded((prev) => {
                              const next = new Set(prev)
                              if (next.has(id)) next.delete(id)
                              else next.add(id)
                              return next
                            })
                          }
                          onOpenDoc={(id) => void openDoc(id)}
                          onAddChild={(parentId) => setNodeModal({ type: 'doc', parentId, title: '' })}
                          onContextMenu={(e, node) => {
                            e.preventDefault()
                            e.stopPropagation()
                            setTreeMenu({ x: e.clientX, y: e.clientY, node })
                          }}
                          canWrite={canWriteSpace}
                        />
                      </div>
                    )}
                  </div>
                ))}
              </div>
              {(overview?.shared.length || 0) > 0 && (
                <div className="docs-section">
                  <div className="docs-section-title">与我共享（{overview?.shared.length}）</div>
                  {overview?.shared.map((d) => (
                    <button
                      key={d.id}
                      className={`docs-result-item${selectedDocId === d.id ? ' active' : ''}`}
                      onClick={() => void openDoc(d.id)}
                    >
                      <span className="docs-result-title">
                        {nodeIcon(d.type)} {d.title}
                      </span>
                      <span className="docs-result-meta">
                        {d.space_name} · {NODE_ROLE_LABELS[d.role] || d.role}
                      </span>
                    </button>
                  ))}
                </div>
              )}
              {(overview?.recent.length || 0) > 0 && !activeSpaceId && (
                <div className="docs-section">
                  <div className="docs-section-title">最近更新</div>
                  {overview?.recent.slice(0, 10).map((d) => (
                    <button
                      key={d.id}
                      className={`docs-result-item${selectedDocId === d.id ? ' active' : ''}`}
                      onClick={() => void openDoc(d.id)}
                    >
                      <span className="docs-result-title">
                        {nodeIcon(d.type)} {d.title}
                      </span>
                      <span className="docs-result-meta">
                        {d.space_name} · {formatDay(d.updated_at)}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      </aside>

      <div className="docs-workspace">
        <main className="docs-main">
          {docLoading ? (
            <div className="empty-state">正在打开文档…</div>
          ) : docError ? (
            <div className="docs-main-body">
              <div className="docs-error-state">
                <div className="docs-error-icon">
                  {docErrorKind === 'forbidden' ? '🔒' : docErrorKind === 'not_found' ? '🗂️' : '☁️'}
                </div>
                <div className="docs-error-title">
                  {docErrorKind === 'forbidden'
                    ? '暂无权限查看该文档'
                    : docErrorKind === 'not_found'
                      ? '文档不存在或已删除'
                      : '暂时无法打开文档'}
                </div>
                <div className="docs-error-sub">{docError}</div>
                <div className="docs-error-actions">
                  {docErrorKind === 'error' && (
                    <button type="button" className="btn btn-primary btn-sm" onClick={retryOpenDoc}>
                      重试
                    </button>
                  )}
                  <button type="button" className="btn btn-ghost btn-sm" onClick={backToDocsHome}>
                    返回文档首页
                  </button>
                </div>
              </div>
            </div>
          ) : doc ? (
            <>
              <header className="docs-main-head">
                <div className="docs-breadcrumb">
                  {doc.breadcrumb.map((b, i) => (
                    <span key={b.id} className="docs-crumb">
                      {i > 0 && <span className="docs-crumb-sep">/</span>}
                      {b.type === 'folder' ? '📁 ' : ''}
                      {b.title}
                    </span>
                  ))}
                </div>
                <div className="docs-main-actions">
                  <span className={`media-chip${doc.role === 'owner' ? ' ok' : ''}`}>
                    {NODE_ROLE_LABELS[doc.role || ''] || doc.role || '只读'}
                  </span>
                  {doc.meeting_id && <span className="media-chip">会议文档</span>}
                  {doc.can_edit && (
                    <>
                      <span className={`docs-save-state ${saveState}${dirty && saveState !== 'saving' && saveState !== 'error' ? ' dirty' : ''}`}>
                        {saveLabel}
                      </span>
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={saveState === 'saving'}
                        title="保存文档 (Ctrl+S)"
                        onClick={() => void saveNow()}
                      >
                        {saveState === 'saving' ? '保存中…' : '保存'}
                      </button>
                    </>
                  )}
                  <div className="docs-export-wrap" ref={exportWrapRef}>
                    <button
                      type="button"
                      className={`btn btn-ghost btn-sm${exportOpen ? ' active' : ''}`}
                      disabled={exportBusy}
                      title="导出文档"
                      onClick={() => setExportOpen((v) => !v)}
                    >
                      {exportBusy ? '导出中…' : '导出 ▾'}
                    </button>
                    {exportOpen && (
                      <div className="docs-export-menu">
                        {doc.type === 'sheet' ? (
                          <>
                            <button type="button" onClick={() => void exportDoc('csv')}>
                              导出为 CSV (.csv)
                            </button>
                            <button type="button" onClick={() => void exportDoc('pdf')}>
                              导出为 PDF (.pdf)
                            </button>
                          </>
                        ) : (
                          <>
                            <button type="button" onClick={() => void exportDoc('md')}>
                              导出为 Markdown (.md)
                            </button>
                            <button type="button" onClick={() => void exportDoc('docx')}>
                              导出为 Word (.docx)
                            </button>
                            <button type="button" onClick={() => void exportDoc('pdf')}>
                              导出为 PDF (.pdf)
                            </button>
                          </>
                        )}
                      </div>
                    )}
                  </div>
                  <button
                    type="button"
                    className={`btn btn-ghost btn-sm${rightPanelOpen ? ' active' : ''}`}
                    title="文档权限设置"
                    onClick={() => {
                      setPermFolder(null)
                      setPermFolderError('')
                      setRightPanelOpen((v) => !v)
                    }}
                  >
                    🔐 权限
                  </button>
                  {doc.can_manage && (
                    <button
                      className="btn btn-ghost btn-sm danger-text"
                      onClick={() => requestDeleteNode({ id: doc.id, title: doc.title, type: doc.type })}
                    >
                      删除
                    </button>
                  )}
                </div>
              </header>
              {pendingDraft && doc.can_edit && (
                <div className="docs-draft-banner">
                  <span>
                    发现 {new Date(pendingDraft.savedAt).toLocaleString('zh-CN', { hour12: false })} 自动保存的草稿，尚未正式保存。
                  </span>
                  <div className="docs-draft-actions">
                    <button type="button" className="btn btn-primary btn-sm" onClick={restoreDraft}>
                      恢复草稿
                    </button>
                    <button type="button" className="btn btn-ghost btn-sm" onClick={discardDraft}>
                      放弃草稿
                    </button>
                  </div>
                </div>
              )}
              <div className={`docs-main-body${doc.type === 'sheet' ? ' sheet-body' : ''}`}>
                {doc.type === 'sheet' ? (
                  <SheetEditor
                    key={`${doc.id}-${editorKey}`}
                    content={draftContent}
                    readOnly={!doc.can_edit}
                    onChange={(json) => markEdited({ content: json })}
                  />
                ) : (
                  <div className="docs-content-card">
                    {doc.can_edit ? (
                      <input
                        className="docs-title-input"
                        value={draftTitle}
                        onChange={(e) => markEdited({ title: e.target.value })}
                        placeholder="请输入标题"
                        maxLength={120}
                      />
                    ) : (
                      <h1 className="docs-title">{doc.title}</h1>
                    )}
                    <div className="docs-meta-line">
                      {doc.creator && <span>创建人：{doc.creator.display_name}</span>}
                      <span>
                        更新于 {new Date(doc.updated_at).toLocaleString('zh-CN', { hour12: false })}
                      </span>
                      {doc.space_name && <span>空间：{doc.space_name}</span>}
                    </div>
                    {doc.meeting_id && (
                      <MeetingTodoPanel meetingId={doc.meeting_id} orgMembers={orgMembers} notify={notify} />
                    )}
                    {doc.can_edit ? (
                      <MarkdownEditor
                        key={`${doc.id}-${editorKey}`}
                        value={draftContent}
                        onChange={(md) => markEdited({ content: md })}
                        orgMembers={orgMembers}
                        currentUserId={me.id}
                        onOpenProfile={onOpenProfile}
                        onOpenDoc={(id) => void openDoc(id)}
                      />
                    ) : (
                      <div className="docs-rendered">
                        {draftContent.trim() ? (
                          <RichText
                            text={draftContent}
                            mentions={mentionList}
                            currentUserId={me.id}
                            onMentionClick={onOpenProfile}
                            onOpenDoc={(id) => void openDoc(id)}
                          />
                        ) : (
                          <div className="empty-small">这篇文档还没有内容</div>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </>
          ) : activeSpace ? (
            <>
              <header className="docs-main-head">
                <div>
                  <div className="docs-space-title">
                    {activeSpace.kind === 'meeting' ? '🗂️ ' : '📚 '}
                    {activeSpace.name}
                  </div>
                  <div className="docs-space-desc">{activeSpace.description || '知识空间'}</div>
                </div>
                <div className="docs-main-actions">
                  <span className="media-chip">{SPACE_ROLE_LABELS[activeSpace.role || ''] || activeSpace.role}</span>
                  {canWriteSpace && (
                    <>
                      <button
                        className="btn btn-primary btn-sm"
                        onClick={() => setNodeModal({ type: 'doc', parentId: null, title: '' })}
                      >
                        ＋ 文档
                      </button>
                      <button
                        className="btn btn-ghost btn-sm"
                        onClick={() => setNodeModal({ type: 'sheet', parentId: null, title: '' })}
                      >
                        ＋ 表格
                      </button>
                      <button
                        className="btn btn-ghost btn-sm"
                        onClick={() => setNodeModal({ type: 'folder', parentId: null, title: '' })}
                      >
                        ＋ 文件夹
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    className={`btn btn-ghost btn-sm${rightPanelOpen ? ' active' : ''}`}
                    title="空间成员设置"
                    onClick={() => setRightPanelOpen((v) => !v)}
                  >
                    👥 成员
                  </button>
                  {canManageSpace && activeSpace.kind !== 'meeting' && activeSpace.role === 'owner' && (
                    <button className="btn btn-ghost btn-sm danger-text" onClick={() => void deleteSpace()}>
                      删除空间
                    </button>
                  )}
                </div>
              </header>
              <div className="docs-main-body">
                <div className="docs-space-home">
                  <div className="docs-space-home-title">开始使用「{activeSpace.name}」</div>
                  <div className="docs-space-home-sub">
                    在左侧目录选择内容，或新建文档 / 表格 / 文件夹。文档支持所见即所得 Markdown 编辑，表格支持常用公式与格式。
                  </div>
                  <div className="docs-space-cards">
                    {canWriteSpace && (
                      <>
                        <button
                          type="button"
                          className="docs-create-card"
                          onClick={() => setNodeModal({ type: 'doc', parentId: null, title: '' })}
                        >
                          <span className="docs-create-icon">📄</span>
                          <span>
                            <strong>新建文档</strong>
                            <small>所见即所得 Markdown 文档</small>
                          </span>
                        </button>
                        <button
                          type="button"
                          className="docs-create-card"
                          onClick={() => setNodeModal({ type: 'sheet', parentId: null, title: '' })}
                        >
                          <span className="docs-create-icon">▦</span>
                          <span>
                            <strong>新建表格</strong>
                            <small>简版 Excel：公式 / 格式 / 粘贴</small>
                          </span>
                        </button>
                        <button
                          type="button"
                          className="docs-create-card"
                          onClick={() => setNodeModal({ type: 'folder', parentId: null, title: '' })}
                        >
                          <span className="docs-create-icon">📁</span>
                          <span>
                            <strong>新建文件夹</strong>
                            <small>按目录层级组织内容</small>
                          </span>
                        </button>
                      </>
                    )}
                  </div>
                  <div className="docs-space-stats">
                    <span>{activeSpace.member_count} 位成员</span>
                    <span>{activeSpace.doc_count} 篇内容</span>
                    {activeSpace.kind === 'meeting' && <span>会议纪要自动沉淀空间</span>}
                  </div>
                </div>
              </div>
            </>
          ) : overviewError && !overview ? (
            <div className="docs-main-body">
              <div className="docs-error-state">
                <div className="docs-error-icon">☁️</div>
                <div className="docs-error-title">文档暂时无法加载</div>
                <div className="docs-error-sub">{overviewError}</div>
                <div className="docs-error-actions">
                  <button type="button" className="btn btn-primary btn-sm" onClick={() => void loadOverview()}>
                    重新加载
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <div className="docs-main-body">
              <div className="docs-welcome">
                <div className="docs-welcome-logo">文</div>
                <div className="docs-welcome-title">云文档 · 知识库</div>
                <div className="docs-welcome-sub">
                  文档、表格与会议纪要统一沉淀在知识空间中，支持目录层级、权限管理与全局 @ 引用。
                </div>
                <button className="btn btn-primary" onClick={() => setShowNewSpace(true)}>
                  新建知识空间
                </button>
              </div>
            </div>
          )}
        </main>

        {rightPanelOpen && !docError && (doc || activeSpace || permFolder || permFolderLoading || permFolderError) && (
          <aside className="docs-right">
            {permFolderLoading ? (
              <>
                <div className="docs-right-head">
                  <div className="docs-right-title">文件夹权限</div>
                  <button type="button" className="icon-btn" title="收起" onClick={() => setRightPanelOpen(false)}>
                    ×
                  </button>
                </div>
                <div className="empty-small">正在加载权限…</div>
              </>
            ) : permFolderError ? (
              <>
                <div className="docs-right-head">
                  <div className="docs-right-title">文件夹权限</div>
                  <button type="button" className="icon-btn" title="收起" onClick={() => setRightPanelOpen(false)}>
                    ×
                  </button>
                </div>
                <div className="docs-empty-note">{permFolderError}</div>
              </>
            ) : permFolder ? (
              <DocPermissionPanel
                key={permFolder.id}
                target={permFolder}
                kind="folder"
                departments={departments}
                orgMembers={orgMembers}
                notify={notify}
                onClose={() => setRightPanelOpen(false)}
                onPermissionsChange={(patch) => setPermFolder((prev) => (prev ? { ...prev, ...patch } : prev))}
              />
            ) : doc ? (
              <DocPermissionPanel
                key={doc.id}
                target={doc}
                kind="doc"
                departments={departments}
                orgMembers={orgMembers}
                notify={notify}
                onClose={() => setRightPanelOpen(false)}
                onPermissionsChange={(patch) => setDoc((prev) => (prev ? { ...prev, ...patch } : prev))}
              />
            ) : activeSpace ? (
              <>
                <div className="docs-right-head">
                  <div className="docs-right-title">空间权限</div>
                  <button type="button" className="icon-btn" title="收起" onClick={() => setRightPanelOpen(false)}>
                    ×
                  </button>
                </div>
                {spaceMembersError && (
                  <div className="docs-empty-note">
                    {spaceMembersError}
                    <button type="button" className="link-btn" onClick={() => void loadSpaceMembers(activeSpace.id)}>
                      重试
                    </button>
                  </div>
                )}
                <div className="docs-perm-section-title">组织权限组</div>
                <div className="docs-perm-hint">
                  按组织架构的部门节点授权，部门及下级部门成员自动获得权限；与个人成员取并集，更高权限生效。
                </div>
                <div className="docs-perm-list">
                  {spaceOrgPerms.map((p) => (
                    <div key={p.department_id} className="docs-perm-row docs-perm-org-row">
                      <span className="docs-perm-org-icon">🏢</span>
                      <div className="docs-perm-info">
                        <span className="docs-perm-name">{deptPath.get(p.department_id) || p.name}</span>
                        <span className="docs-perm-sub">组织节点</span>
                      </div>
                      {canManageSpace ? (
                        <select
                          value={p.role}
                          disabled={spaceOrgBusy}
                          onChange={(e) => void updateSpaceOrgPermission(p.department_id, e.target.value)}
                        >
                          <option value="viewer">可查看</option>
                          <option value="editor">可编辑</option>
                        </select>
                      ) : (
                        <span className="tag tag-admin">{SPACE_ROLE_LABELS[p.role] || p.role}</span>
                      )}
                      {canManageSpace && (
                        <button
                          className="icon-btn danger-text"
                          title="移除组织权限"
                          disabled={spaceOrgBusy}
                          onClick={() => void removeSpaceOrgPermission(p.department_id)}
                        >
                          ×
                        </button>
                      )}
                    </div>
                  ))}
                  {spaceOrgPerms.length === 0 && <div className="empty-small">暂无组织权限组</div>}
                </div>
                {canManageSpace && (
                  <div className="docs-perm-add docs-perm-add-col">
                    {spaceOrgCandidates.length > 0 ? (
                      <>
                        <select value={spaceOrgDept} onChange={(e) => setSpaceOrgDept(e.target.value)}>
                          <option value="">选择组织节点…</option>
                          {spaceOrgCandidates.map((d) => (
                            <option key={d.id} value={d.id}>
                              {d.label}
                            </option>
                          ))}
                        </select>
                        <div className="docs-perm-add-row">
                          <select value={spaceOrgRole} onChange={(e) => setSpaceOrgRole(e.target.value)}>
                            <option value="viewer">可查看</option>
                            <option value="editor">可编辑</option>
                          </select>
                          <button
                            className="btn btn-primary btn-sm"
                            disabled={!spaceOrgDept || spaceOrgBusy}
                            onClick={() => void addSpaceOrgPermission()}
                          >
                            添加组织
                          </button>
                        </div>
                      </>
                    ) : (
                      <div className="docs-perm-hint">
                        {departments.length === 0
                          ? '组织还没有部门架构，请先在通讯录中创建部门。'
                          : '所有部门都已添加权限。'}
                      </div>
                    )}
                  </div>
                )}

                <div className="docs-perm-section-title">个人成员</div>
                {canManageSpace ? (
                  <div className="docs-perm-add docs-perm-add-col">
                    <select value={memberUser} onChange={(e) => setMemberUser(e.target.value)}>
                      <option value="">选择组织成员…</option>
                      {memberCandidates.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.display_name}（@{m.username}）
                        </option>
                      ))}
                    </select>
                    <div className="docs-perm-add-row">
                      <select value={memberRole} onChange={(e) => setMemberRole(e.target.value)}>
                        <option value="viewer">可查看</option>
                        <option value="editor">可编辑</option>
                        <option value="admin">管理员</option>
                        {activeSpace.role === 'owner' && <option value="owner">所有者</option>}
                      </select>
                      <button className="btn btn-primary btn-sm" disabled={!memberUser} onClick={() => void addSpaceMember()}>
                        添加成员
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="settings-hint">只有空间所有者或管理员可以管理成员。</div>
                )}
                <div className="docs-perm-list">
                  {spaceMembers.map((m) => (
                    <div key={m.user_id} className="docs-perm-row">
                      <Avatar name={m.display_name} color={m.avatar_color} size={28} />
                      <div className="docs-perm-info">
                        <span className="docs-perm-name">{m.display_name}</span>
                        <span className="docs-perm-sub">@{m.username}</span>
                      </div>
                      {canManageSpace && activeSpace.role === 'owner' ? (
                        <select value={m.role} onChange={(e) => void updateSpaceMember(m.user_id, e.target.value)}>
                          <option value="owner">所有者</option>
                          <option value="admin">管理员</option>
                          <option value="editor">可编辑</option>
                          <option value="viewer">可查看</option>
                        </select>
                      ) : (
                        <span className="tag tag-admin">{SPACE_ROLE_LABELS[m.role] || m.role}</span>
                      )}
                      {canManageSpace && !(m.user_id === me.id && m.role === 'owner') && (
                        <button
                          className="icon-btn danger-text"
                          title="移出空间"
                          onClick={() => void removeSpaceMember(m.user_id)}
                        >
                          ×
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              </>
            ) : null}
          </aside>
        )}
      </div>

      {showNewSpace && (
        <div className="modal-backdrop" onClick={() => setShowNewSpace(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-title">新建知识空间</div>
            <label className="modal-field">
              <span>空间名称</span>
              <input
                autoFocus
                value={spaceName}
                onChange={(e) => setSpaceName(e.target.value)}
                placeholder="例如：产品知识库"
                maxLength={64}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void createSpace()
                }}
              />
            </label>
            <label className="modal-field">
              <span>空间说明（可选）</span>
              <input
                value={spaceDesc}
                onChange={(e) => setSpaceDesc(e.target.value)}
                placeholder="简单描述这个空间的用途"
                maxLength={200}
              />
            </label>
            <div className="modal-actions">
              <button className="btn btn-ghost" onClick={() => setShowNewSpace(false)}>
                取消
              </button>
              <button className="btn btn-primary" disabled={!spaceName.trim() || spaceBusy} onClick={() => void createSpace()}>
                {spaceBusy ? '创建中…' : '创建'}
              </button>
            </div>
          </div>
        </div>
      )}

      {nodeModal && (
        <div className="modal-backdrop" onClick={() => setNodeModal(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-title">
              {nodeModal.type === 'folder' ? '新建文件夹' : nodeModal.type === 'sheet' ? '新建表格' : '新建文档'}
            </div>
            <div className="node-type-tabs">
              {(
                [
                  ['doc', '📄 文档'],
                  ['sheet', '▦ 表格'],
                  ['folder', '📁 文件夹'],
                ] as const
              ).map(([type, label]) => (
                <button
                  key={type}
                  type="button"
                  className={nodeModal.type === type ? 'active' : ''}
                  onClick={() => setNodeModal((prev) => (prev ? { ...prev, type } : prev))}
                >
                  {label}
                </button>
              ))}
            </div>
            {nodeModal.parentId && <div className="settings-hint">将创建在所选目录下</div>}
            <label className="modal-field">
              <span>
                {nodeModal.type === 'folder' ? '文件夹名称' : nodeModal.type === 'sheet' ? '表格名称' : '文档标题'}
              </span>
              <input
                autoFocus
                value={nodeModal.title}
                onChange={(e) => setNodeModal((prev) => (prev ? { ...prev, title: e.target.value } : prev))}
                placeholder={
                  nodeModal.type === 'folder'
                    ? '例如：需求文档'
                    : nodeModal.type === 'sheet'
                      ? '例如：项目排期表'
                      : '请输入标题'
                }
                maxLength={120}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void createNode()
                }}
              />
            </label>
            <div className="modal-actions">
              <button className="btn btn-ghost" onClick={() => setNodeModal(null)}>
                取消
              </button>
              <button className="btn btn-primary" disabled={!nodeModal.title.trim() || nodeBusy} onClick={() => void createNode()}>
                {nodeBusy ? '创建中…' : '创建'}
              </button>
            </div>
          </div>
        </div>
      )}

      {treeMenu && (
        <ContextMenu
          x={treeMenu.x}
          y={treeMenu.y}
          items={treeMenuItems(treeMenu.node)}
          onClose={() => setTreeMenu(null)}
        />
      )}

      {renameNode && (
        <div className="modal-backdrop" onClick={() => setRenameNode(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-title">重命名</div>
            <label className="modal-field">
              <span>名称</span>
              <input
                autoFocus
                value={renameNode.title}
                onChange={(e) => setRenameNode((prev) => (prev ? { ...prev, title: e.target.value } : prev))}
                maxLength={120}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void renameNodeAction()
                }}
              />
            </label>
            <div className="modal-actions">
              <button className="btn btn-ghost" onClick={() => setRenameNode(null)}>
                取消
              </button>
              <button className="btn btn-primary" disabled={!renameNode.title.trim() || opBusy} onClick={() => void renameNodeAction()}>
                {opBusy ? '保存中…' : '确定'}
              </button>
            </div>
          </div>
        </div>
      )}

      {moveNode && (
        <div className="modal-backdrop" onClick={() => setMoveNode(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-title">移动「{moveNode.node.title}」</div>
            <label className="modal-field">
              <span>目标位置</span>
              <select
                value={moveNode.targetId}
                onChange={(e) => setMoveNode((prev) => (prev ? { ...prev, targetId: e.target.value } : prev))}
              >
                <option value="">空间根目录</option>
                {moveFolders.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.path}
                  </option>
                ))}
              </select>
            </label>
            <div className="modal-actions">
              <button className="btn btn-ghost" onClick={() => setMoveNode(null)}>
                取消
              </button>
              <button className="btn btn-primary" disabled={opBusy} onClick={() => void moveNodeAction()}>
                {opBusy ? '移动中…' : '移动到此处'}
              </button>
            </div>
          </div>
        </div>
      )}

      {deleteTarget && (
        <div className="modal-backdrop" onClick={() => setDeleteTarget(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-title">
              {deleteTarget.type === 'folder' ? '删除文件夹' : '删除内容'}
            </div>
            {deleteTarget.type === 'folder' ? (
              <div className="settings-hint">
                确定删除文件夹「{deleteTarget.title}」吗？该操作会<strong>递归删除其中的全部内容</strong>
                {deleteTarget.count > 0 ? `（共 ${deleteTarget.count} 项）` : ''}，且无法恢复。
              </div>
            ) : (
              <div className="settings-hint">确定删除「{deleteTarget.title}」吗？删除后无法恢复。</div>
            )}
            <div className="modal-actions">
              <button className="btn btn-ghost" onClick={() => setDeleteTarget(null)}>
                取消
              </button>
              <button className="btn btn-danger" disabled={opBusy} onClick={() => void confirmDeleteNode()}>
                {opBusy ? '删除中…' : deleteTarget.type === 'folder' ? '确认删除文件夹' : '确认删除'}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  )
}

function TreeNodes({
  nodes,
  depth,
  activeDocId,
  expanded,
  onToggle,
  onOpenDoc,
  onAddChild,
  onContextMenu,
  canWrite,
}: {
  nodes: DocNode[]
  depth: number
  activeDocId: string | null
  expanded: Set<string>
  onToggle: (id: string) => void
  onOpenDoc: (id: string) => void
  onAddChild: (parentId: string) => void
  onContextMenu: (e: React.MouseEvent, node: DocNode) => void
  canWrite: boolean
}) {
  return (
    <>
      {nodes.map((n) => {
        const isFolder = n.type === 'folder'
        const open = expanded.has(n.id)
        return (
          <div key={n.id} className="docs-tree-node">
            <div
              className={`docs-tree-row${activeDocId === n.id ? ' active' : ''}`}
              style={{ paddingLeft: `${8 + depth * 14}px` }}
              onContextMenu={(e) => onContextMenu(e, n)}
            >
              <button
                className="docs-tree-label"
                onClick={() => (isFolder ? onToggle(n.id) : onOpenDoc(n.id))}
                title={n.title}
              >
                <span className="docs-tree-caret">{isFolder ? (open ? '▾' : '▸') : ''}</span>
                <span className="docs-tree-icon">{nodeIcon(n.type)}</span>
                <span className="docs-tree-text">{n.title}</span>
              </button>
              {isFolder && canWrite && (
                <button
                  className="docs-tree-add"
                  title="在此目录新建文档 / 表格 / 子文件夹"
                  onClick={(e) => {
                    e.stopPropagation()
                    onAddChild(n.id)
                  }}
                >
                  ＋
                </button>
              )}
            </div>
            {isFolder && open && n.children && n.children.length > 0 && (
              <TreeNodes
                nodes={n.children}
                depth={depth + 1}
                activeDocId={activeDocId}
                expanded={expanded}
                onToggle={onToggle}
                onOpenDoc={onOpenDoc}
                onAddChild={onAddChild}
                onContextMenu={onContextMenu}
                canWrite={canWrite}
              />
            )}
          </div>
        )
      })}
    </>
  )
}
