import { friendlyError } from './errors'
import { useEffect, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent, type MouseEvent as ReactMouseEvent } from 'react'
import { api } from './api'
import { realtime } from './realtime'
import type { Conversation, Message, MessageReaction, User } from './types'
import { Avatar } from './components/Avatar'
import { IconCollapse, IconExpand, IconGear, IconMeeting, IconPhone, IconSearch, IconUserPlus } from './components/Icons'
import { conversationPeer, conversationTitle } from './ConversationList'
import { formatClock, formatDay, formatDuration, formatSize } from './util'
import { RichText } from './richtext'
import { htmlToMarkdown } from './richpaste'
import { ScreenshotEditor } from './ScreenshotEditor'
import { ContextMenu, FileInfoModal, type ContextMenuItem, type FileInfoData } from './ContextMenu'
import { StatusBadge } from './StatusBadge'
import { readChatDraft, writeChatDraft } from './persist'

export interface UploadingState {
  index: number
  total: number
  pct: number
}

interface Props {
  conversation: Conversation
  me: User
  messages: Message[]
  online: Set<string>
  hasMore: boolean
  loadingOlder: boolean
  uploading: UploadingState | null
  highlightMessageId: string | null
  onSendText: (text: string) => Promise<void>
  onSendFiles: (files: File[]) => Promise<File[]>
  onToggleReaction: (messageId: string, emoji: string) => void
  onLoadOlder: () => void
  onStartMeeting: () => void
  onStartCall: (userId: string, media: 'audio' | 'video') => void
  onJoinMeeting: (meetingId: string) => Promise<void>
  onOpenProfile: (userId: string) => void
  onOpenSearch: () => void
  onOpenAddMembers: () => void
  onOpenSettings: () => void
  onOpenDoc: (docId: string) => void
  notify: (msg: string) => void
}

type Popover = null | 'emoji' | 'attach' | 'tools'
type EmojiTab = 'recent' | 'smile' | 'gesture' | 'symbol'

const DEFAULT_COMPOSER_HEIGHT = 132
const MIN_COMPOSER_HEIGHT = 116
const QUICK_REACTIONS = [
  'OK', 'GET', '👌', '👍', '✅', '🤝', '😄',
  '😂', '🥳', '🎉', '👏', '🙌', '❤️', '😍',
  '🌹', '😮', '😱', '🙏', '😅', '😔',
]

const REACTION_LABELS: Record<string, string> = {
  OK: '明白',
  GET: '收到',
  '👌': '好的',
  '👍': '点赞',
  '✅': '同意',
  '🤝': '合作',
  '😄': '高兴',
  '😂': '大笑',
  '🥳': '庆祝',
  '🎉': '撒花庆祝',
  '👏': '鼓掌',
  '🙌': '欢迎赞同',
  '❤️': '喜欢',
  '😍': '满意',
  '🌹': '送花认可',
  '😮': '惊讶',
  '😱': '震惊',
  '🙏': '感谢抱拳',
  '😅': '尴尬为难',
  '😔': '遗憾',
}

function isTextReaction(emoji: string) {
  return /^[A-Za-z0-9]+$/.test(emoji)
}

function messageReadInfo(m: Message, conversation: Conversation, me: User) {
  const recipients = conversation.members.filter((u) => u.id !== me.id)
  const readIds = new Set(m.read_by || [])
  const readers = recipients.filter((u) => readIds.has(u.id))
  const unread = recipients.filter((u) => !readIds.has(u.id))
  return { recipients, readers, unread }
}

function callStatusLabel(status: string) {
  if (status === 'rejected') return '已拒绝'
  if (status === 'cancelled') return '已取消'
  return '未接听'
}

const EMOJI_TABS: { key: EmojiTab; label: string; icon: string; emojis: string[] }[] = [
  {
    key: 'recent',
    label: '常用',
    icon: '👍',
    emojis: ['👍', '👏', '🙏', '💪', '👌', '😄', '😂', '😊', '🤔', '❤️', '🎉', '🔥', '✅', '❌', '🙌', '😎', '🤝', '👀', '💯', '🥳', '😅', '😉', '🤗', '😴', '🤯', '😇', '🤩', '😘', '🥰', '🌹', '☕'],
  },
  {
    key: 'smile',
    label: '表情',
    icon: '😀',
    emojis: ['😀', '😃', '😄', '😁', '😆', '😅', '🤣', '😂', '🙂', '😉', '😊', '😇', '🥰', '😍', '🤩', '😘', '😗', '😚', '😋', '😛', '😜', '🤪', '🧐', '🤓', '😎', '🥳', '😞', '😔', '😟', '😕', '🙁', '☹️', '🥺', '😢', '🤯', '😳', '🥵', '🥶', '😱', '🤗', '🤔', '🤭', '🤫', '😶', '😐', '😑', '😬', '😯', '😦', '😧', '😮', '😲', '🥱', '😴', '🤤', '😪', '😵', '🤐', '🥴', '🤧', '😷', '🤒', '🤕'],
  },
  {
    key: 'gesture',
    label: '手势',
    icon: '👋',
    emojis: ['👋', '🤚', '🖐️', '✋', '🖖', '👌', '🤏', '✌️', '🤞', '🤟', '🤘', '🤙', '👈', '👉', '👆', '👇', '☝️', '👍', '👏', '🙌', '👐', '🤲', '🤝', '🙏', '💪', '🦾', '💅', '👀', '👁️', '👅', '👄'],
  },
  {
    key: 'symbol',
    label: '符号',
    icon: '✨',
    emojis: ['❤️', '🧡', '💛', '💚', '💙', '💜', '🖤', '🤍', '❣️', '💕', '💞', '💓', '💗', '💖', '💘', '💝', '💯', '🔥', '✨', '🎉', '🎊', '✅', '❌', '⭕', '❗', '❓', '💤', '💥', '💫', '💦', '💨', '🌹', '🌺', '🌸', '🌼', '🌻', '🍀', '⭐', '🌟', '☀️', '🌙', '⛅', '🌈', '☕', '🍵', '🍺', '🎂', '🍎', '🍉', '🚀', '📌', '📎', '💡', '🎯', '🏆', '💎', '🎁', '🎵'],
  },
]

function pad2(n: number) {
  return n < 10 ? `0${n}` : String(n)
}

function fileStamp() {
  const d = new Date()
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`
}

function clampNum(v: number, min: number, max: number) {
  return Math.min(Math.max(v, min), Math.max(min, max))
}

function escapeRegExp(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

interface PendingAttachment {
  id: string
  file: File
  preview?: string
}

export function ChatView(props: Props) {
  const { conversation, me, messages, online, hasMore, loadingOlder, uploading, highlightMessageId } = props
  const [text, setText] = useState(() => readChatDraft(conversation.id))
  const [sending, setSending] = useState(false)
  const [attachments, setAttachments] = useState<PendingAttachment[]>([])
  const attachmentsRef = useRef<PendingAttachment[]>([])
  attachmentsRef.current = attachments
  const attachSeqRef = useRef(0)
  const [msgMenu, setMsgMenu] = useState<{ x: number; y: number; message: Message } | null>(null)
  const [callMenuOpen, setCallMenuOpen] = useState(false)
  const callMenuRef = useRef<HTMLDivElement | null>(null)
  const [readDetail, setReadDetail] = useState<Message | null>(null)
  const [fileInfo, setFileInfo] = useState<{ info: FileInfoData; url: string } | null>(null)
  const [popover, setPopover] = useState<Popover>(null)
  const [emojiTab, setEmojiTab] = useState<EmojiTab>('recent')
  const [mentionOpen, setMentionOpen] = useState(false)
  const [mentionQuery, setMentionQuery] = useState('')
  const [mentionStart, setMentionStart] = useState<number | null>(null)
  const [mentionHasAt, setMentionHasAt] = useState(false)
  const [recording, setRecording] = useState(false)
  const [screenshotSrc, setScreenshotSrc] = useState<string | null>(null)
  const [formatBarOpen, setFormatBarOpen] = useState<boolean>(() => {
    try {
      return localStorage.getItem('etone_format_toolbar') === '1'
    } catch {
      return false
    }
  })
  const [composerHeight, setComposerHeight] = useState<number>(() => {
    try {
      const n = Number(localStorage.getItem('etone_composer_height'))
      return Number.isFinite(n) && n >= MIN_COMPOSER_HEIGHT ? n : DEFAULT_COMPOSER_HEIGHT
    } catch {
      return DEFAULT_COMPOSER_HEIGHT
    }
  })
  const [paneHeight, setPaneHeight] = useState(0)

  const listRef = useRef<HTMLDivElement | null>(null)
  const paneRef = useRef<HTMLElement | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const textRef = useRef(text)
  textRef.current = text
  const mentionInputRef = useRef<HTMLInputElement | null>(null)
  const mentionListRef = useRef<HTMLDivElement | null>(null)
  const composerRef = useRef<HTMLDivElement | null>(null)
  const mediaInputRef = useRef<HTMLInputElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const recorderRef = useRef<MediaRecorder | null>(null)
  const chunksRef = useRef<Blob[]>([])
  const prevConvRef = useRef('')
  const prevLastIdRef = useRef('')
  const highlightRef = useRef<string | null>(null)
  highlightRef.current = highlightMessageId
  const composerHeightRef = useRef(composerHeight)
  composerHeightRef.current = composerHeight
  const prevNormalHeightRef = useRef<number>((() => {
    try {
      const n = Number(localStorage.getItem('etone_composer_restore_height'))
      return Number.isFinite(n) && n >= MIN_COMPOSER_HEIGHT ? n : DEFAULT_COMPOSER_HEIGHT
    } catch {
      return DEFAULT_COMPOSER_HEIGHT
    }
  })())

  // Measure chat pane so the composer can be dragged / grown to half of it.
  useEffect(() => {
    const el = paneRef.current
    if (!el) return
    const update = () => setPaneHeight(el.clientHeight)
    update()
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(update) : null
    ro?.observe(el)
    window.addEventListener('resize', update)
    return () => {
      ro?.disconnect()
      window.removeEventListener('resize', update)
    }
  }, [])

  const maxComposerHeight = paneHeight > 0 ? Math.max(MIN_COMPOSER_HEIGHT + 40, Math.round(paneHeight * 0.78)) : composerHeight
  const effectiveComposerHeight = clampNum(composerHeight, MIN_COMPOSER_HEIGHT, maxComposerHeight)
  const isLargeComposer = paneHeight > 0 && effectiveComposerHeight >= paneHeight * 0.4

  function saveComposerHeight(h: number) {
    try {
      localStorage.setItem('etone_composer_height', String(Math.round(h)))
    } catch {
      // ignore
    }
  }
  function saveRestoreHeight(h: number) {
    prevNormalHeightRef.current = h
    try {
      localStorage.setItem('etone_composer_restore_height', String(Math.round(h)))
    } catch {
      // ignore
    }
  }
  function onResizeStart(e: ReactMouseEvent) {
    e.preventDefault()
    const startY = e.clientY
    const startH = effectiveComposerHeight
    const maxH = maxComposerHeight
    const minH = MIN_COMPOSER_HEIGHT
    document.body.classList.add('resizing-composer')
    const onMove = (ev: globalThis.MouseEvent) => {
      const next = clampNum(startH + (startY - ev.clientY), minH, maxH)
      setComposerHeight(next)
    }
    const onUp = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      document.body.classList.remove('resizing-composer')
      saveComposerHeight(composerHeightRef.current)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }
  function toggleGrowComposer() {
    if (paneHeight <= 0) return
    const maxH = maxComposerHeight
    if (isLargeComposer) {
      const restored = clampNum(prevNormalHeightRef.current, MIN_COMPOSER_HEIGHT, maxH)
      setComposerHeight(restored)
      saveComposerHeight(restored)
    } else {
      saveRestoreHeight(effectiveComposerHeight)
      const half = clampNum(Math.round(paneHeight * 0.5), MIN_COMPOSER_HEIGHT, maxH)
      setComposerHeight(half)
      saveComposerHeight(half)
    }
    setPopover(null)
  }

  // Reset composer-level UI when switching conversations. The typed text is
  // restored from a per-conversation local draft instead of being cleared.
  useEffect(() => {
    setPopover(null)
    closeMention()
    setScreenshotSrc(null)
  }, [conversation.id])

  // Persist the composer draft on every change and flush synchronously before
  // refresh/navigation so a half-typed message is never lost.
  useEffect(() => {
    writeChatDraft(conversation.id, text)
  }, [conversation.id, text])

  useEffect(() => {
    const flush = () => writeChatDraft(conversation.id, textRef.current)
    window.addEventListener('beforeunload', flush)
    window.addEventListener('pagehide', flush)
    return () => {
      window.removeEventListener('beforeunload', flush)
      window.removeEventListener('pagehide', flush)
      flush()
    }
  }, [conversation.id])

  // Keep the newest message in view; when jumping from search, scroll to the target instead.
  useEffect(() => {
    const el = listRef.current
    if (!el) return
    const lastId = messages.length ? messages[messages.length - 1].id : ''
    if (prevConvRef.current !== conversation.id) {
      el.scrollTop = el.scrollHeight
      prevConvRef.current = conversation.id
      prevLastIdRef.current = lastId
      return
    }
    if (highlightRef.current) {
      prevLastIdRef.current = lastId
      return
    }
    if (lastId && lastId !== prevLastIdRef.current) {
      el.scrollTop = el.scrollHeight
    }
    prevLastIdRef.current = lastId
  }, [conversation.id, messages])

  useEffect(() => {
    if (!highlightMessageId) return
    const el = document.querySelector(`[data-msg-id="${highlightMessageId}"]`)
    if (el) el.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }, [highlightMessageId, messages])

  // Close popovers / mention picker when clicking outside the composer.
  useEffect(() => {
    if (!popover && !mentionOpen) return
    const onDocDown = (e: MouseEvent) => {
      if (composerRef.current && !composerRef.current.contains(e.target as Node)) {
        setPopover(null)
        closeMention()
      }
    }
    document.addEventListener('mousedown', onDocDown)
    return () => document.removeEventListener('mousedown', onDocDown)
  }, [popover, mentionOpen])

  useEffect(() => {
    if (!callMenuOpen) return
    const onDocDown = (e: MouseEvent) => {
      if (callMenuRef.current && !callMenuRef.current.contains(e.target as Node)) setCallMenuOpen(false)
    }
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') setCallMenuOpen(false)
    }
    document.addEventListener('mousedown', onDocDown)
    window.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDocDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [callMenuOpen])

  // Stop any recorder when leaving.
  useEffect(() => {
    return () => {
      const rec = recorderRef.current
      if (rec && rec.state !== 'inactive') {
        try {
          rec.stop()
        } catch {
          // ignore
        }
      }
    }
  }, [])

  const peer = conversationPeer(conversation, me)
  const title = conversationTitle(conversation, me)

  function openMsgMenu(e: ReactMouseEvent<HTMLDivElement>, m: Message) {
    e.preventDefault()
    e.stopPropagation()
    setMsgMenu({ x: e.clientX, y: e.clientY, message: m })
  }

  async function copyTextToClipboard(text: string, okMessage: string) {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text)
      } else {
        const ta = document.createElement('textarea')
        ta.value = text
        ta.style.position = 'fixed'
        ta.style.opacity = '0'
        document.body.appendChild(ta)
        ta.select()
        document.execCommand('copy')
        ta.remove()
      }
      props.notify(okMessage)
    } catch {
      props.notify('复制失败，请手动选择文字复制')
    }
  }

  function triggerDownload(url: string, name: string) {
    const a = document.createElement('a')
    a.href = url
    a.download = name
    document.body.appendChild(a)
    a.click()
    a.remove()
  }

  function taskFileInfo(m: Message): { info: FileInfoData; url: string } | null {
    const file = m.content?.file as { id: string; name: string; mime: string; size: number } | undefined
    if (!file) return null
    return {
      info: {
        name: file.name,
        mime: file.mime,
        size: file.size,
        senderName: m.sender?.display_name || '我',
        createdAt: m.created_at,
      },
      url: api.fileUrl(file.id, true),
    }
  }

  function buildMessageMenuItems(m: Message): ContextMenuItem[] {
    const items: ContextMenuItem[] = []
    const c = m.content || {}
    if (m.kind === 'text' || m.kind === 'file' || m.kind === 'meeting') {
      items.push({
        node: (
          <div className="msg-quick-reactions" role="group" aria-label="表情回复">
            {QUICK_REACTIONS.map((emoji) => {
              const active = (m.reactions || []).some(
                (r) => r.emoji === emoji && r.users.some((u) => u.id === me.id),
              )
              return (
                <button
                  key={emoji}
                  type="button"
                  className={`quick-reaction-btn${isTextReaction(emoji) ? ' is-text' : ''}${active ? ' active' : ''}`}
                  title={`${REACTION_LABELS[emoji] || '表情回复'} · 用 ${emoji} 回复`}
                  onClick={(e) => {
                    e.stopPropagation()
                    setMsgMenu(null)
                    props.onToggleReaction(m.id, emoji)
                  }}
                >
                  {emoji}
                </button>
              )
            })}
          </div>
        ),
      })
      items.push({ separator: true })
    }
    if (m.kind === 'call') {
      const mediaLabel = c.media === 'video' ? '视频通话' : '语音通话'
      const statusLabel = callStatusLabel(String(c.status || ''))
      const caller = String(c.caller_name || m.sender?.display_name || '对方')
      const callee = String(c.callee_name || '')
      const summary = `${mediaLabel} ${statusLabel}（${callee ? `${caller} 呼叫 ${callee}` : caller}）`
      items.push({ label: '复制通话记录', icon: '⧉', onClick: () => void copyTextToClipboard(summary, '已复制通话记录') })
    } else if (m.kind === 'text' || m.kind === 'system') {
      const txt = String(c.text || '')
      if (txt) items.push({ label: '复制文字', icon: '⧉', onClick: () => void copyTextToClipboard(txt, '已复制文字') })
    } else if (m.kind === 'meeting_doc') {
      const docId = typeof c.doc_id === 'string' ? c.doc_id : ''
      items.push({
        label: '查看文档',
        icon: '📄',
        disabled: !docId,
        onClick: () => docId && props.onOpenDoc(docId),
      })
      items.push({
        label: '复制文档标题',
        icon: '⧉',
        onClick: () => void copyTextToClipboard(String(c.title || '会议文档'), '已复制标题'),
      })
      if (c.summary_excerpt) {
        items.push({
          label: '复制摘要',
          icon: '📝',
          onClick: () => void copyTextToClipboard(String(c.summary_excerpt), '已复制摘要'),
        })
      }
    } else if (m.kind === 'meeting') {
      items.push({
        label: '复制会议标题',
        icon: '⧉',
        onClick: () => void copyTextToClipboard(String(c.title || '会议'), '已复制会议标题'),
      })
    } else if (m.kind === 'meeting_summary') {
      items.push({
        label: '复制会议纪要',
        icon: '📝',
        onClick: () => void copyTextToClipboard(String(c.summary || ''), '已复制会议纪要'),
      })
    } else if (m.kind === 'file') {
      const file = c.file as { id: string; name: string; mime: string; size: number } | undefined
      if (file) {
        const info = taskFileInfo(m)
        const url = api.fileUrl(file.id, true)
        items.push({ label: '下载文件', icon: '⬇', onClick: () => triggerDownload(url, file.name) })
        items.push({ label: '复制文件名', icon: '⧉', onClick: () => void copyTextToClipboard(file.name, '已复制文件名') })
        if (info) items.push({ label: '文件信息', icon: 'ℹ️', onClick: () => setFileInfo(info) })
      }
    }
    if (m.sender && m.sender.id !== me.id) {
      if (items.length > 0) items.push({ separator: true })
      items.push({
        label: '查看资料',
        icon: '👤',
        onClick: () => m.sender && props.onOpenProfile(m.sender.id),
      })
    }
    return items
  }

  function togglePopover(next: Popover) {
    setPopover((prev) => (prev === next ? null : next))
    if (mentionOpen) closeMention()
  }

  function toggleFormatBar() {
    setFormatBarOpen((prev) => {
      const next = !prev
      try {
        localStorage.setItem('etone_format_toolbar', next ? '1' : '0')
      } catch {
        // ignore
      }
      return next
    })
  }

  function currentSelection() {
    const el = textareaRef.current
    const start = el?.selectionStart ?? text.length
    const end = el?.selectionEnd ?? start
    return { start, end }
  }

  function applyEdit(nextText: string, selStart: number, selEnd: number) {
    setText(nextText)
    setPopover(null)
    requestAnimationFrame(() => {
      const el = textareaRef.current
      if (el) {
        el.focus()
        el.setSelectionRange(selStart, selEnd)
      }
    })
  }

  function wrapSelection(prefix: string, suffix: string, placeholder = '文本') {
    const { start, end } = currentSelection()
    const selected = text.slice(start, end) || placeholder
    const next = text.slice(0, start) + prefix + selected + suffix + text.slice(end)
    applyEdit(next, start + prefix.length, start + prefix.length + selected.length)
  }

  function prefixLine(prefix: string) {
    const { start } = currentSelection()
    const lineStart = text.lastIndexOf('\n', start - 1) + 1
    const nl = text.indexOf('\n', start)
    const lineEnd = nl === -1 ? text.length : nl
    const line = text.slice(lineStart, lineEnd)
    const newLine = line.startsWith(prefix) ? line.slice(prefix.length) : prefix + line
    const next = text.slice(0, lineStart) + newLine + text.slice(lineEnd)
    const caret = start + (newLine.length - line.length)
    applyEdit(next, caret, caret)
  }

  function insertLink() {
    const { start, end } = currentSelection()
    const label = text.slice(start, end) || '链接文字'
    const snippet = `[${label}](https://)`
    const next = text.slice(0, start) + snippet + text.slice(end)
    const urlStart = start + label.length + 3
    applyEdit(next, urlStart, urlStart + 8)
  }

  function insertEmoji(emoji: string) {
    const { start, end } = currentSelection()
    const next = text.slice(0, start) + emoji + text.slice(end)
    setPopover(null)
    applyEdit(next, start + emoji.length, start + emoji.length)
  }

  // ---- mention picker ----
  const mentionMembers = conversation.members.filter((m) => {
    const q = mentionQuery.trim().toLowerCase()
    if (!q) return true
    return m.display_name.toLowerCase().includes(q) || m.username.toLowerCase().includes(q)
  })
  const mentionPopoverMembersRef = useRef<User[]>(mentionMembers)
  mentionPopoverMembersRef.current = mentionMembers

  function closeMention() {
    setMentionOpen(false)
    setMentionQuery('')
    setMentionStart(null)
    setMentionHasAt(false)
  }

  function openMentionByButton() {
    const el = textareaRef.current
    const start = el?.selectionStart ?? text.length
    const end = el?.selectionEnd ?? start
    const next = text.slice(0, start) + '@' + text.slice(end)
    setText(next)
    setPopover(null)
    setMentionStart(start)
    setMentionHasAt(true)
    setMentionQuery('')
    setMentionOpen(true)
    requestAnimationFrame(() => mentionInputRef.current?.focus())
  }

  function pickMention(member: User) {
    const start = mentionStart ?? 0
    const end = mentionHasAt ? start + 1 : start
    const insert = `@${member.display_name} `
    const next = text.slice(0, start) + insert + text.slice(end)
    setText(next)
    closeMention()
    const caret = start + insert.length
    requestAnimationFrame(() => {
      const el = textareaRef.current
      if (el) {
        el.focus()
        el.setSelectionRange(caret, caret)
      }
    })
  }

  function focusMentionItem(index: number) {
    const btns = mentionListRef.current?.querySelectorAll<HTMLButtonElement>('.mention-item')
    btns?.[index]?.focus()
  }

  function onMentionItemKeyDown(e: KeyboardEvent<HTMLButtonElement>, index: number, member: User) {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      const total = mentionPopoverMembersRef.current.length
      if (index + 1 < total) focusMentionItem(index + 1)
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      if (index === 0) mentionInputRef.current?.focus()
      else focusMentionItem(index - 1)
    } else if (e.key === 'Enter') {
      e.preventDefault()
      pickMention(member)
    } else if (e.key === 'Escape') {
      e.preventDefault()
      closeMention()
      requestAnimationFrame(() => textareaRef.current?.focus())
    }
  }

  // ---- atomic @mentions inside the textarea ----
  const mentionRegexSource = useMemo(() => {
    const names = conversation.members
      .map((m) => m.display_name)
      .filter(Boolean)
      .sort((a, b) => b.length - a.length)
      .map(escapeRegExp)
    if (names.length === 0) return ''
    return '@(?:' + names.join('|') + ')'
  }, [conversation.members])

  function getMentionRanges(value: string): { start: number; end: number }[] {
    if (!mentionRegexSource) return []
    const re = new RegExp(mentionRegexSource, 'g')
    const ranges: { start: number; end: number }[] = []
    let m: RegExpExecArray | null
    while ((m = re.exec(value)) !== null) {
      let end = m.index + m[0].length
      // Treat the trailing space as part of the mention token so it moves/deletes as one unit.
      if (value[end] === ' ') end++
      ranges.push({ start: m.index, end })
      if (m[0].length === 0) re.lastIndex++
    }
    return ranges
  }

  function replaceTextRange(el: HTMLTextAreaElement, value: string, start: number, end: number, replacement: string, caret: number) {
    const next = value.slice(0, start) + replacement + value.slice(end)
    setText(next)
    requestAnimationFrame(() => {
      el.focus()
      el.setSelectionRange(caret, caret)
    })
  }

  function expandSelectionToMentions(el: HTMLTextAreaElement) {
    const start = el.selectionStart
    const end = el.selectionEnd
    if (start === end) return
    let ns = start
    let ne = end
    for (const r of getMentionRanges(el.value)) {
      if (start < r.end && end > r.start) {
        ns = Math.min(ns, r.start)
        ne = Math.max(ne, r.end)
      }
    }
    if (ns !== start || ne !== end) el.setSelectionRange(ns, ne)
  }

  function onTextMouseUp(e: ReactMouseEvent<HTMLTextAreaElement>) {
    const el = e.currentTarget
    window.setTimeout(() => expandSelectionToMentions(el), 0)
  }

  function onTextDoubleClick(e: ReactMouseEvent<HTMLTextAreaElement>) {
    const el = e.currentTarget
    const pos = el.selectionStart
    const r = getMentionRanges(el.value).find((range) => pos >= range.start && pos <= range.end)
    if (r) {
      e.preventDefault()
      el.setSelectionRange(r.start, r.end)
    }
  }

  function onTextChange(next: string, cursor: number) {
    // A freshly typed single '@' opens the picker and moves focus to its search box.
    if (
      next.length === text.length + 1 &&
      cursor > 0 &&
      next[cursor - 1] === '@' &&
      next.slice(0, cursor - 1) + next.slice(cursor) === text
    ) {
      setText(next)
      setPopover(null)
      setMentionStart(cursor - 1)
      setMentionHasAt(true)
      setMentionQuery('')
      setMentionOpen(true)
      requestAnimationFrame(() => mentionInputRef.current?.focus())
      return
    }
    setText(next)
    if (mentionOpen) closeMention()
  }

  function addPendingFiles(files: File[]) {
    if (files.length === 0) return
    const items: PendingAttachment[] = files.map((f) => ({
      id: `att-${Date.now()}-${attachSeqRef.current++}`,
      file: f,
      preview: f.type.startsWith('image/') ? URL.createObjectURL(f) : undefined,
    }))
    setAttachments((prev) => [...prev, ...items])
    setPopover(null)
    closeMention()
  }

  function removePendingFile(id: string) {
    setAttachments((prev) => {
      const target = prev.find((a) => a.id === id)
      if (target?.preview) URL.revokeObjectURL(target.preview)
      return prev.filter((a) => a.id !== id)
    })
  }

  useEffect(() => {
    return () => {
      attachmentsRef.current.forEach((a) => {
        if (a.preview) URL.revokeObjectURL(a.preview)
      })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  function onPaste(e: ClipboardEvent<HTMLTextAreaElement>) {
    const files: File[] = []
    const cd = e.clipboardData
    if (cd) {
      if (cd.files && cd.files.length > 0) {
        for (const f of Array.from(cd.files)) files.push(f)
      } else if (cd.items) {
        for (const item of Array.from(cd.items)) {
          if (item.kind === 'file') {
            const f = item.getAsFile()
            if (f) files.push(f)
          }
        }
      }
    }
    if (files.length > 0) {
      e.preventDefault()
      const stamp = fileStamp()
      const normalized = files.map((f, idx) => {
        if (f.type.startsWith('image/') && (!f.name || f.name === 'image.png' || f.name === 'image.jpg')) {
          return new File([f], `粘贴图片-${stamp}-${idx + 1}.png`, { type: f.type })
        }
        return f
      })
      // Pasted images/files are attached to the composer first; they are only
      // sent when the user confirms with Ctrl+Enter / the send button.
      addPendingFiles(normalized)
      return
    }
    // Rich HTML (web pages, Word, Google Docs...): convert to our markdown
    // subset so formatting survives pasting even though the composer is plain text.
    if (cd) {
      const html = cd.getData('text/html')
      const plain = cd.getData('text/plain') || ''
      if (html && html.trim()) {
        let md = ''
        try {
          md = htmlToMarkdown(html)
        } catch {
          md = ''
        }
        if (md.trim() && md.trim() !== plain.trim()) {
          e.preventDefault()
          const el = e.currentTarget
          const start = el.selectionStart ?? text.length
          const end = el.selectionEnd ?? start
          const next = text.slice(0, start) + md + text.slice(end)
          setPopover(null)
          if (mentionOpen) closeMention()
          applyEdit(next, start + md.length, start + md.length)
        }
      }
    }
  }

  async function handlePickedFiles(list: FileList | null) {
    const files = list ? Array.from(list) : []
    if (files.length === 0) return
    addPendingFiles(files)
  }

  // ---- screen capture ----
  async function takeScreenshot() {
    setPopover(null)
    if (!navigator.mediaDevices?.getDisplayMedia) {
      props.notify('当前浏览器不支持屏幕捕获')
      return
    }
    let stream: MediaStream | null = null
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false })
      const video = document.createElement('video')
      video.muted = true
      video.srcObject = stream
      await new Promise<void>((resolve) => {
        video.onloadedmetadata = () => resolve()
        window.setTimeout(resolve, 1500)
      })
      await video.play().catch(() => {})
      await new Promise((r) => window.setTimeout(r, 250))
      if (!video.videoWidth || !video.videoHeight) throw new Error('未能获取屏幕画面')
      const canvas = document.createElement('canvas')
      canvas.width = video.videoWidth
      canvas.height = video.videoHeight
      canvas.getContext('2d')?.drawImage(video, 0, 0)
      setScreenshotSrc(canvas.toDataURL('image/png'))
    } catch (err) {
      const rawName = typeof err === 'object' && err && 'name' in err ? String((err as { name?: string }).name || '') : ''
      const rawMsg = err instanceof Error ? err.message : ''
      const cancelled = rawName === 'NotAllowedError' || rawName === 'AbortError' || /Permission|denied|cancel/i.test(rawMsg)
      props.notify(cancelled ? '已取消屏幕共享' : `截图失败：${friendlyError(err, '请稍后重试')}`)
    } finally {
      stream?.getTracks().forEach((t) => t.stop())
    }
  }

  async function startRecording() {
    setPopover(null)
    if (!navigator.mediaDevices?.getDisplayMedia || typeof MediaRecorder === 'undefined') {
      props.notify('当前浏览器不支持录屏')
      return
    }
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false })
      const mime = MediaRecorder.isTypeSupported('video/webm;codecs=vp9')
        ? 'video/webm;codecs=vp9'
        : MediaRecorder.isTypeSupported('video/webm')
          ? 'video/webm'
          : ''
      const rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined)
      recorderRef.current = rec
      chunksRef.current = []
      rec.ondataavailable = (e) => {
        if (e.data.size > 0) chunksRef.current.push(e.data)
      }
      rec.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop())
        recorderRef.current = null
        setRecording(false)
        const blob = new Blob(chunksRef.current, { type: 'video/webm' })
        chunksRef.current = []
        if (blob.size > 0) {
          const file = new File([blob], `屏幕录制-${fileStamp()}.webm`, { type: 'video/webm' })
          addPendingFiles([file])
          props.notify('屏幕录制已添加到输入框，按 Ctrl+Enter 发送')
        }
      }
      stream.getVideoTracks()[0]?.addEventListener('ended', () => {
        if (rec.state !== 'inactive') rec.stop()
      })
      rec.start(1000)
      setRecording(true)
      props.notify('已开始录屏，点击“停止录制”结束并发送')
    } catch (err) {
      const rawName = typeof err === 'object' && err && 'name' in err ? String((err as { name?: string }).name || '') : ''
      const rawMsg = err instanceof Error ? err.message : ''
      const cancelled = rawName === 'NotAllowedError' || rawName === 'AbortError' || /Permission|denied|cancel/i.test(rawMsg)
      props.notify(cancelled ? '已取消屏幕共享' : `录屏失败：${friendlyError(err, '请稍后重试')}`)
    }
  }

  function stopRecording() {
    const rec = recorderRef.current
    if (rec && rec.state !== 'inactive') rec.stop()
  }

  async function doSend() {
    const value = text.trim()
    if ((!value && attachments.length === 0) || sending || uploading !== null) return
    setSending(true)
    try {
      let current = attachments
      if (current.length > 0) {
        const failed = await props.onSendFiles(current.map((a) => a.file))
        const failedSet = new Set(failed)
        current.forEach((a) => {
          if (!failedSet.has(a.file) && a.preview) URL.revokeObjectURL(a.preview)
        })
        const remaining = current.filter((a) => failedSet.has(a.file))
        setAttachments(remaining)
        current = remaining
      }
      if (value) {
        await props.onSendText(value)
        setText('')
      }
      setPopover(null)
      closeMention()
      requestAnimationFrame(() => textareaRef.current?.focus())
    } catch {
      // parent shows toast; keep text/attachments for retry
    } finally {
      setSending(false)
    }
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    const key = e.key.toLowerCase()
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault()
      void doSend()
      return
    }
    if ((e.ctrlKey || e.metaKey) && !e.altKey) {
      if (key === 'b') {
        e.preventDefault()
        wrapSelection('**', '**')
        return
      }
      if (key === 'i') {
        e.preventDefault()
        wrapSelection('*', '*')
        return
      }
      if (key === 'u') {
        e.preventDefault()
        wrapSelection('__', '__')
        return
      }
    }
    if (e.key === 'Escape') {
      if (mentionOpen) {
        closeMention()
        return
      }
      if (popover) {
        setPopover(null)
        return
      }
    }
    const el = e.currentTarget
    const start = el.selectionStart
    const end = el.selectionEnd
    if (start === end && mentionRegexSource) {
      const ranges = getMentionRanges(el.value)
      if (e.key === 'Backspace') {
        const r = ranges.find((r) => start > r.start && start <= r.end)
        if (r) {
          e.preventDefault()
          replaceTextRange(el, el.value, r.start, r.end, '', r.start)
          return
        }
      } else if (e.key === 'Delete') {
        const r = ranges.find((r) => start >= r.start && start < r.end)
        if (r) {
          e.preventDefault()
          replaceTextRange(el, el.value, r.start, r.end, '', r.start)
          return
        }
      } else if (e.key === 'ArrowLeft') {
        const r = ranges.find((r) => start > r.start && start <= r.end)
        if (r) {
          e.preventDefault()
          el.setSelectionRange(r.start, r.start)
          return
        }
      } else if (e.key === 'ArrowRight') {
        const r = ranges.find((r) => start >= r.start && start < r.end)
        if (r) {
          e.preventDefault()
          el.setSelectionRange(r.end, r.end)
          return
        }
      }
    }
  }

  const currentEmojiTab = EMOJI_TABS.find((t) => t.key === emojiTab) || EMOJI_TABS[0]

  return (
    <>
      <section className="main-pane chat-pane" ref={paneRef}>
        <header className="chat-header">
          <div className="chat-title-wrap">
            <div className="chat-title-line">
              <div className="chat-title">{title}</div>
              {conversation.type === 'direct' && <StatusBadge status={peer?.status} className="chat-title-status" />}
            </div>
            <div className="chat-sub">
              {conversation.type === 'group' ? (
                `${conversation.members.length} 位成员`
              ) : (
                <span className={`chat-presence${peer && online.has(peer.id) ? ' online' : ''}`}>
                  <span className="chat-presence-dot" />
                  {peer && online.has(peer.id) ? '在线' : '离线'}
                </span>
              )}
            </div>
          </div>
          <div className="chat-actions">
            {conversation.type === 'direct' ? (
              <div className="chat-call-wrap" ref={callMenuRef}>
                <button
                  type="button"
                  className={`icon-btn icon-btn-svg chat-call-trigger${callMenuOpen ? ' active' : ''}`}
                  title="语音通话 / 视频通话"
                  aria-haspopup="menu"
                  aria-expanded={callMenuOpen}
                  onClick={() => setCallMenuOpen((v) => !v)}
                >
                  <IconPhone />
                </button>
                {callMenuOpen && (
                  <div className="chat-call-menu" role="menu">
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setCallMenuOpen(false)
                        if (peer) props.onStartCall(peer.id, 'audio')
                      }}
                    >
                      <IconPhone />
                      <span>语音通话</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setCallMenuOpen(false)
                        if (peer) props.onStartCall(peer.id, 'video')
                      }}
                    >
                      <IconMeeting />
                      <span>视频通话</span>
                    </button>
                  </div>
                )}
              </div>
            ) : (
              <button className="btn btn-ghost btn-sm meeting-btn" title="发起会议（可自由开关音频和摄像头）" onClick={props.onStartMeeting}>
                <IconMeeting />
                <span>会议</span>
              </button>
            )}
            <span className="chat-actions-divider" />
            <button className="icon-btn icon-btn-svg" title="查找聊天记录" onClick={props.onOpenSearch}>
              <IconSearch />
            </button>
            <button
              className="icon-btn icon-btn-svg"
              title={conversation.type === 'direct' ? '拉人并创建群聊' : '添加群成员'}
              onClick={props.onOpenAddMembers}
            >
              <IconUserPlus />
            </button>
            <button className="icon-btn icon-btn-svg" title="聊天设置" onClick={props.onOpenSettings}>
              <IconGear />
            </button>
          </div>
        </header>

        <div className="messages" ref={listRef}>
          {hasMore && (
            <div className="load-older">
              <button className="btn btn-ghost btn-sm" disabled={loadingOlder} onClick={props.onLoadOlder}>
                {loadingOlder ? '加载中…' : '加载更早消息'}
              </button>
            </div>
          )}
          {messages.length === 0 && <div className="empty-chat">还没有消息，发一条打个招呼吧</div>}
          {messages.map((m, idx) => {
            const prev = idx > 0 ? messages[idx - 1] : null
            const showDay = !prev || formatDay(prev.created_at) !== formatDay(m.created_at)
            if (m.kind === 'system') {
              return (
                <div key={m.id} data-msg-id={m.id} onContextMenu={(e) => openMsgMenu(e, m)}>
                  {showDay && <div className="day-divider">{formatDay(m.created_at)}</div>}
                  <div className={`sys-msg${m.id === highlightMessageId ? ' highlight' : ''}`}>
                    <SystemMessage message={m} conversation={conversation} onOpenProfile={props.onOpenProfile} />
                  </div>
                </div>
              )
            }
            if (m.kind === 'call') {
              const c = m.content || {}
              const mediaLabel = c.media === 'video' ? '视频通话' : '语音通话'
              const status = String(c.status || 'missed')
              const caller = String(c.caller_name || m.sender?.display_name || '对方')
              const callee = String(c.callee_name || '')
              const sender = m.sender
              const senderName = sender?.display_name || '系统'
              return (
                <div key={m.id} data-msg-id={m.id} onContextMenu={(e) => openMsgMenu(e, m)}>
                  {showDay && <div className="day-divider">{formatDay(m.created_at)}</div>}
                  <div className={`msg-row call-msg-row${m.id === highlightMessageId ? ' highlight' : ''}`}>
                    {sender ? (
                      <button
                        type="button"
                        className="msg-avatar-btn"
                        title={`查看 ${senderName} 的资料`}
                        onClick={() => props.onOpenProfile(sender.id)}
                      >
                        <Avatar name={senderName} color={sender.avatar_color || '#8a94a6'} size={36} />
                      </button>
                    ) : (
                      <span className="msg-avatar-btn">
                        <Avatar name={senderName} color="#8a94a6" size={36} />
                      </span>
                    )}
                    <div className="msg-body">
                      <div className="msg-meta">
                        <span className="msg-name">{senderName}</span>
                        <span className="msg-time">{formatClock(m.created_at)}</span>
                      </div>
                      <div className={`call-record status-${status}`}>
                        <div className="call-record-icon">{c.media === 'video' ? '🎥' : '📞'}</div>
                        <div className="call-record-body">
                          <div className="call-record-title">
                            {mediaLabel} · {callStatusLabel(status)}
                          </div>
                          <div className="call-record-sub">
                            {callee ? `${caller} 呼叫 ${callee}` : `${caller} 发起`}
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              )
            }
            if (m.kind === 'meeting_summary') {
              return (
                <div key={m.id} data-msg-id={m.id} onContextMenu={(e) => openMsgMenu(e, m)}>
                  {showDay && <div className="day-divider">{formatDay(m.created_at)}</div>}
                  <div className={`meeting-summary-card${m.id === highlightMessageId ? ' highlight' : ''}`}>
                    <div className="meeting-summary-head">
                      <span className="meeting-summary-title">📝 会议纪要</span>
                      <span className="meeting-summary-meeting">{m.content?.title || '会议'}</span>
                    </div>
                    <div className="meeting-summary-body">
                      <RichText text={m.content?.summary || ''} />
                    </div>
                  </div>
                </div>
              )
            }
            if (m.kind === 'meeting_doc') {
              return (
                <div key={m.id} data-msg-id={m.id} onContextMenu={(e) => openMsgMenu(e, m)}>
                  {showDay && <div className="day-divider">{formatDay(m.created_at)}</div>}
                  <MeetingDocMessage
                    message={m}
                    me={me}
                    highlighted={m.id === highlightMessageId}
                    onOpenDoc={props.onOpenDoc}
                    onOpenProfile={props.onOpenProfile}
                  />
                </div>
              )
            }
            const mine = m.sender?.id === me.id
            const sender = m.sender
            const senderName = mine ? '我' : sender?.display_name || '系统'
            const mentions: { id: string; name: string }[] = Array.isArray(m.content?.mentions)
              ? (m.content.mentions as { id: string; name: string }[]).filter((x) => x && typeof x.id === 'string' && typeof x.name === 'string')
              : []
            const mentionsMe = mentions.some((x) => x.id === me.id)
            const reactions: MessageReaction[] = Array.isArray(m.reactions) ? m.reactions : []
            const readInfo = mine ? messageReadInfo(m, conversation, me) : null
            return (
              <div key={m.id} data-msg-id={m.id} onContextMenu={(e) => openMsgMenu(e, m)}>
                {showDay && <div className="day-divider">{formatDay(m.created_at)}</div>}
                <div className={`msg-row${mine ? ' mine' : ''}${mentionsMe ? ' mention-me' : ''}${m.id === highlightMessageId ? ' highlight' : ''}`}>
                  {sender ? (
                    <button
                      type="button"
                      className="msg-avatar-btn"
                      title={`查看 ${senderName} 的资料`}
                      onClick={() => props.onOpenProfile(sender.id)}
                    >
                      <Avatar name={senderName} color={sender.avatar_color || '#8a94a6'} size={36} />
                    </button>
                  ) : (
                    <span className="msg-avatar-btn">
                      <Avatar name={senderName} color="#8a94a6" size={36} />
                    </span>
                  )}
                  <div className="msg-body">
                    <div className="msg-meta">
                      <span className="msg-name">{senderName}</span>
                      <span className="msg-time">{formatClock(m.created_at)}</span>
                    </div>
                    <div className={`msg-bubble kind-${m.kind}`}>
                      {m.kind === 'text' && (
                        <div className="msg-text">
                          <RichText
                            text={m.content?.text || ''}
                            mentions={mentions}
                            currentUserId={me.id}
                            onMentionClick={props.onOpenProfile}
                          />
                        </div>
                      )}
                      {m.kind === 'file' && (
                        <FileMessage
                          message={m}
                          notify={props.notify}
                          onFileInfo={(info, url) => setFileInfo({ info, url })}
                        />
                      )}
                      {m.kind === 'meeting' && <MeetingCard message={m} onJoin={props.onJoinMeeting} />}
                      {m.kind !== 'text' && m.kind !== 'file' && m.kind !== 'meeting' && (
                        <div className="msg-text">[未知消息]</div>
                      )}
                    </div>
                    {reactions.length > 0 && (
                      <div className="msg-reactions">
                        {reactions.map((r) => {
                          const mineReacted = r.users.some((u) => u.id === me.id)
                          const names = r.users.map((u) => u.display_name || u.username || '成员').join('、')
                          return (
                            <button
                              key={r.emoji}
                              type="button"
                              className={`reaction-chip${mineReacted ? ' mine' : ''}`}
                              title={`${names} 用 ${r.emoji} 回复`}
                              onClick={(e) => {
                                e.stopPropagation()
                                props.onToggleReaction(m.id, r.emoji)
                              }}
                            >
                              <span className={`reaction-emoji${isTextReaction(r.emoji) ? ' is-text' : ''}`}>{r.emoji}</span>
                              <span className="reaction-names">{names}</span>
                            </button>
                          )
                        })}
                      </div>
                    )}
                    {mine && readInfo && (
                      conversation.type === 'direct' ? (
                        <div className={`msg-read ${readInfo.readers.length > 0 ? 'is-read' : 'is-unread'}`}>
                          {readInfo.readers.length > 0 ? '已读' : '未读'}
                        </div>
                      ) : (
                        <button
                          type="button"
                          className={`msg-read msg-read-btn ${readInfo.readers.length > 0 && readInfo.unread.length === 0 ? 'is-read' : 'is-unread'}`}
                          title="查看已读 / 未读成员"
                          onClick={() => setReadDetail(m)}
                        >
                          {readInfo.readers.length === 0
                            ? `未读 ${readInfo.unread.length}`
                            : readInfo.unread.length === 0
                              ? '全部已读'
                              : `${readInfo.readers.length} 已读 · ${readInfo.unread.length} 未读`}
                        </button>
                      )
                    )}
                  </div>
                </div>
              </div>
            )
          })}
        </div>

        <div
          className={`composer${isLargeComposer ? ' large' : ''}`}
          style={{ height: `${effectiveComposerHeight}px` }}
          ref={composerRef}
          onDragOver={(e) => {
            if (e.dataTransfer?.types?.includes('Files')) e.preventDefault()
          }}
          onDrop={(e) => {
            if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
              e.preventDefault()
              void handlePickedFiles(e.dataTransfer.files)
            }
          }}
        >
          <div className="composer-resize-handle" title="拖动调整输入框高度" onMouseDown={onResizeStart}>
            <span className="composer-resize-grip" />
          </div>
          {uploading !== null && (
            <div className="uploading-bar">
              <span>
                正在上传文件（{uploading.index}/{uploading.total}）… {uploading.pct}%
              </span>
              <div className="uploading-track">
                <div className="uploading-fill" style={{ width: `${uploading.pct}%` }} />
              </div>
            </div>
          )}
          {recording && (
            <div className="recording-bar">
              <span className="rec-dot" />
              <span>正在录制屏幕…</span>
              <button className="btn btn-sm recording-stop" onClick={stopRecording}>
                停止录制
              </button>
            </div>
          )}
          <div className="composer-box">
            {attachments.length > 0 && (
              <div className="composer-attachments">
                {attachments.map((att) => (
                  <div key={att.id} className={`attachment-chip${att.preview ? ' image' : ''}`} title={att.file.name}>
                    {att.preview ? (
                      <img className="attachment-thumb" src={att.preview} alt="图片附件" />
                    ) : (
                      <span className="attachment-file-icon">{att.file.type.startsWith('video/') ? '🎬' : '📎'}</span>
                    )}
                    {!att.preview && <span className="attachment-name">{att.file.name}</span>}
                    <span className="attachment-size">{formatSize(att.file.size)}</span>
                    <button
                      type="button"
                      className="attachment-remove"
                      title="移除附件"
                      onClick={() => removePendingFile(att.id)}
                    >
                      ×
                    </button>
                  </div>
                ))}
              </div>
            )}
            <textarea
              ref={textareaRef}
              value={text}
              onChange={(e) => onTextChange(e.target.value, e.target.selectionStart ?? e.target.value.length)}
              onKeyDown={onKeyDown}
              onPaste={onPaste}
              onMouseUp={onTextMouseUp}
              onDoubleClick={onTextDoubleClick}
              placeholder={`发送给 ${title}：输入消息，Ctrl+Enter 发送，Enter 换行（支持 Ctrl+V 粘贴文件/截图，先添加到输入框）`}
            />
            <div className="composer-toolbar">
              {formatBarOpen ? (
                <div className="composer-format-tools">
                  <button type="button" className="tool-btn format-tool" title="加粗 (Ctrl+B)" onClick={() => wrapSelection('**', '**')}>
                    <b>B</b>
                  </button>
                  <button type="button" className="tool-btn format-tool" title="删除线" onClick={() => wrapSelection('~~', '~~')}>
                    <s>S</s>
                  </button>
                  <button type="button" className="tool-btn format-tool" title="斜体 (Ctrl+I)" onClick={() => wrapSelection('*', '*')}>
                    <i>I</i>
                  </button>
                  <button type="button" className="tool-btn format-tool" title="下划线 (Ctrl+U)" onClick={() => wrapSelection('__', '__')}>
                    <u>U</u>
                  </button>
                  <button type="button" className="tool-btn format-tool" title="有序列表" onClick={() => prefixLine('1. ')}>
                    1.
                  </button>
                  <button type="button" className="tool-btn format-tool" title="无序列表" onClick={() => prefixLine('- ')}>
                    •
                  </button>
                  <button type="button" className="tool-btn format-tool" title="引用" onClick={() => prefixLine('> ')}>
                    ❝
                  </button>
                  <button type="button" className="tool-btn format-tool" title="链接" onClick={insertLink}>
                    🔗
                  </button>
                  <button type="button" className="tool-btn format-tool" title="行内代码 / 代码块" onClick={() => wrapSelection('`', '`', 'code')}>
                    {'{}'}
                  </button>
                </div>
              ) : (
                <div className="composer-format-placeholder" />
              )}
              <div className="composer-tools">
                <button
                  type="button"
                  className={`tool-btn format-toggle${formatBarOpen ? ' active' : ''}`}
                  title={formatBarOpen ? '隐藏格式工具栏' : '显示格式工具栏'}
                  aria-label={formatBarOpen ? '隐藏格式工具栏' : '显示格式工具栏'}
                  aria-pressed={formatBarOpen}
                  onClick={toggleFormatBar}
                >
                  Aa
                </button>
                <button
                  type="button"
                  className={`tool-btn${popover === 'emoji' ? ' active' : ''}`}
                  title="表情"
                  onClick={() => togglePopover('emoji')}
                >
                  😊
                </button>
                <span className="mention-anchor">
                  <button
                    type="button"
                    className={`tool-btn${mentionOpen ? ' active' : ''}`}
                    title="@ 提及成员"
                    onClick={openMentionByButton}
                  >
                    @
                  </button>
                  {mentionOpen && (
                    <div className="mention-popup">
                      <input
                        ref={mentionInputRef}
                        className="mention-search"
                        value={mentionQuery}
                        onChange={(e) => setMentionQuery(e.target.value)}
                        placeholder="搜索成员并选择 @..."
                        autoFocus
                        onKeyDown={(e) => {
                          if (e.key === 'ArrowDown') {
                            e.preventDefault()
                            if (mentionMembers.length > 0) focusMentionItem(0)
                          } else if (e.key === 'Enter') {
                            e.preventDefault()
                            if (mentionMembers[0]) pickMention(mentionMembers[0])
                          } else if (e.key === 'Escape') {
                            e.preventDefault()
                            closeMention()
                            requestAnimationFrame(() => textareaRef.current?.focus())
                          }
                        }}
                      />
                      <div className="mention-list" ref={mentionListRef}>
                        {mentionMembers.map((m, idx) => (
                          <button
                            type="button"
                            key={m.id}
                            className="mention-item"
                            onMouseDown={(e) => {
                              e.preventDefault()
                              pickMention(m)
                            }}
                            onKeyDown={(e) => onMentionItemKeyDown(e, idx, m)}
                          >
                            <Avatar name={m.display_name} color={m.avatar_color} size={26} />
                            <span className="mention-name">{m.display_name}</span>
                            <span className="mention-username">@{m.username}</span>
                          </button>
                        ))}
                        {mentionMembers.length === 0 && <div className="empty-small">没有匹配的成员</div>}
                      </div>
                    </div>
                  )}
                </span>
                <button
                  type="button"
                  className={`tool-btn${popover === 'tools' ? ' active' : ''}`}
                  title="截图 / 录屏"
                  onClick={() => togglePopover('tools')}
                >
                  ✂
                </button>
                <button
                  type="button"
                  className={`tool-btn${popover === 'attach' ? ' active' : ''}`}
                  title="上传文件 / 图片 / 视频"
                  onClick={() => togglePopover('attach')}
                >
                  ＋
                </button>
                <button
                  type="button"
                  className="tool-btn tool-btn-svg"
                  title={isLargeComposer ? '还原输入框' : '放大输入框（半屏）'}
                  onClick={toggleGrowComposer}
                >
                  {isLargeComposer ? <IconCollapse /> : <IconExpand />}
                </button>
                <button
                  type="button"
                  className="btn btn-primary btn-sm send-btn"
                  onClick={doSend}
                  disabled={(!text.trim() && attachments.length === 0) || sending || uploading !== null}
                  title="发送 (Ctrl+Enter)"
                >
                  发送
                </button>
              </div>

              <input
                ref={mediaInputRef}
                type="file"
                accept="image/*,video/*"
                multiple
                hidden
                onChange={(e) => {
                  void handlePickedFiles(e.target.files)
                  e.target.value = ''
                }}
              />
              <input
                ref={fileInputRef}
                type="file"
                multiple
                hidden
                onChange={(e) => {
                  void handlePickedFiles(e.target.files)
                  e.target.value = ''
                }}
              />

              {popover === 'emoji' && (
                <div className="composer-popover emoji-panel">
                  <div className="emoji-grid">
                    {currentEmojiTab.emojis.map((emoji, i) => (
                      <button type="button" key={`${emoji}-${i}`} className="emoji-btn" onClick={() => insertEmoji(emoji)}>
                        {emoji}
                      </button>
                    ))}
                  </div>
                  <div className="emoji-tabs">
                    {EMOJI_TABS.map((t) => (
                      <button
                        type="button"
                        key={t.key}
                        className={emojiTab === t.key ? 'active' : ''}
                        onClick={() => setEmojiTab(t.key)}
                        title={t.label}
                      >
                        {t.icon}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {popover === 'attach' && (
                <div className="composer-popover attach-menu">
                  <button
                    type="button"
                    onClick={() => {
                      setPopover(null)
                      mediaInputRef.current?.click()
                    }}
                  >
                    <span className="attach-icon">🖼️</span> 图片 / 视频
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setPopover(null)
                      fileInputRef.current?.click()
                    }}
                  >
                    <span className="attach-icon">📄</span> 本地文件
                  </button>
                  <div className="composer-popover-hint">支持多选；也可以 Ctrl+V 粘贴图片/文件到输入框，确认后再统一发送</div>
                </div>
              )}

              {popover === 'tools' && (
                <div className="composer-popover tools-menu">
                  <button type="button" onClick={takeScreenshot}>
                    <span className="attach-icon">✂️</span> 截图（框选编辑）
                  </button>
                  <button type="button" onClick={startRecording}>
                    <span className="attach-icon">⏺</span> 录屏
                  </button>
                  <div className="composer-popover-hint">首次使用需在浏览器弹窗中允许共享屏幕</div>
                </div>
              )}
            </div>
          </div>
        </div>
      </section>
      {screenshotSrc && (
        <ScreenshotEditor
          imageSrc={screenshotSrc}
          onCancel={() => setScreenshotSrc(null)}
          onConfirm={async (file) => {
            setScreenshotSrc(null)
            addPendingFiles([file])
            props.notify('截图已添加到输入框，按 Ctrl+Enter 发送')
          }}
        />
      )}
      {msgMenu && (
        <ContextMenu
          x={msgMenu.x}
          y={msgMenu.y}
          items={buildMessageMenuItems(msgMenu.message)}
          onClose={() => setMsgMenu(null)}
        />
      )}
      {fileInfo && (
        <FileInfoModal
          info={fileInfo.info}
          onClose={() => setFileInfo(null)}
          onDownload={() => triggerDownload(fileInfo.url, fileInfo.info.name)}
        />
      )}
      {readDetail && (() => {
        const info = messageReadInfo(readDetail, conversation, me)
        const renderUsers = (users: User[], emptyText: string) =>
          users.length === 0 ? (
            <div className="read-detail-empty">{emptyText}</div>
          ) : (
            <div className="read-detail-list">
              {users.map((u) => (
                <div key={u.id} className="read-detail-user">
                  <Avatar name={u.display_name} color={u.avatar_color || '#8a94a6'} size={26} />
                  <span className="read-detail-name">{u.display_name}</span>
                  <span className="read-detail-username">@{u.username}</span>
                </div>
              ))}
            </div>
          )
        return (
          <div className="modal-backdrop" onClick={() => setReadDetail(null)}>
            <div className="modal read-detail-modal" onClick={(e) => e.stopPropagation()}>
              <div className="modal-title">消息已读状态</div>
              <div className="read-detail-section">
                <div className="read-detail-title read">已读 <span>{info.readers.length} 人</span></div>
                {renderUsers(info.readers, '还没有人已读')}
              </div>
              <div className="read-detail-section">
                <div className="read-detail-title unread">未读 <span>{info.unread.length} 人</span></div>
                {renderUsers(info.unread, '所有人都已读')}
              </div>
              <div className="modal-actions">
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => setReadDetail(null)}>
                  关闭
                </button>
              </div>
            </div>
          </div>
        )
      })()}
    </>
  )
}

function SystemMessage({
  message,
  conversation,
  onOpenProfile,
}: {
  message: Message
  conversation: Conversation
  onOpenProfile: (userId: string) => void
}) {
  const text = String(message.content?.text || '')
  const mentions: { id: string; name: string }[] = []
  if (Array.isArray(message.content?.mentions)) {
    for (const item of message.content.mentions) {
      if (item && typeof item.id === 'string' && typeof item.name === 'string' && !mentions.some((m) => m.id === item.id)) {
        mentions.push({ id: item.id, name: item.name })
      }
    }
  }
  if (mentions.length === 0) {
    for (const m of conversation.members) {
      if (!mentions.some((x) => x.id === m.id)) mentions.push({ id: m.id, name: m.display_name })
    }
    if (message.sender && !mentions.some((x) => x.id === message.sender!.id)) {
      mentions.push({ id: message.sender.id, name: message.sender.display_name })
    }
  }
  if (mentions.length === 0 || !text) return <>{text}</>
  const names = [...new Set(mentions.map((m) => m.name).filter(Boolean))].sort((a, b) => b.length - a.length)
  if (names.length === 0) return <>{text}</>
  const re = new RegExp('(' + names.map(escapeRegExp).join('|') + ')', 'g')
  const parts = text.split(re)
  return (
    <>
      {parts.map((part, i) => {
        if (i % 2 === 1) {
          const target = mentions.find((m) => m.name === part)
          if (target) {
            return (
              <button
                type="button"
                key={i}
                className="sys-user-link"
                title={`查看 ${target.name} 的资料`}
                onClick={() => onOpenProfile(target.id)}
              >
                {part}
              </button>
            )
          }
        }
        return <span key={i}>{part}</span>
      })}
    </>
  )
}

function probeMediaDuration(el: HTMLMediaElement, onDuration: (d: number) => void) {
  if (Number.isFinite(el.duration) && el.duration > 0) {
    onDuration(el.duration)
    return () => {}
  }
  let done = false
  const finish = (d: number) => {
    if (done || !Number.isFinite(d) || d <= 0) return
    done = true
    onDuration(d)
    try {
      el.currentTime = 0
    } catch {
      // ignore
    }
    el.removeEventListener('durationchange', onDur)
  }
  const onDur = () => finish(el.duration)
  el.addEventListener('durationchange', onDur)
  try {
    // MediaRecorder WebM files lack duration metadata; seeking far ahead forces Chromium to compute it.
    el.currentTime = 1e101
  } catch {
    // ignore
  }
  const timer = window.setTimeout(() => {
    if (!done && Number.isFinite(el.duration) && el.duration > 0) finish(el.duration)
  }, 2500)
  return () => {
    el.removeEventListener('durationchange', onDur)
    window.clearTimeout(timer)
  }
}

function FileMessage({
  message,
  notify,
  onFileInfo,
}: {
  message: Message
  notify: (msg: string) => void
  onFileInfo: (info: FileInfoData, url: string) => void
}) {
  const file = message.content?.file as { id: string; name: string; mime: string; size: number } | undefined
  const [duration, setDuration] = useState<number | null>(null)
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null)
  const cleanupRef = useRef<(() => void) | null>(null)
  useEffect(() => {
    return () => {
      cleanupRef.current?.()
    }
  }, [])
  if (!file) return <div className="msg-text">[文件信息缺失]</div>
  const url = api.fileUrl(file.id)
  const downloadUrl = api.fileUrl(file.id, true)
  const isImage = (file.mime || '').startsWith('image/')
  const isVideo = (file.mime || '').startsWith('video/')
  const isAudio = (file.mime || '').startsWith('audio/')
  const isMedia = isImage || isVideo || isAudio
  const icon = isImage ? '🖼️' : isVideo ? '🎬' : isAudio ? '🎵' : '📄'
  const onMediaMeta = (e: React.SyntheticEvent<HTMLMediaElement>) => {
    cleanupRef.current?.()
    cleanupRef.current = probeMediaDuration(e.currentTarget, setDuration)
  }
  function handleContextMenu(e: React.MouseEvent) {
    e.preventDefault()
    e.stopPropagation()
    setMenu({ x: e.clientX, y: e.clientY })
  }
  function download() {
    const a = document.createElement('a')
    a.href = downloadUrl
    a.download = file!.name
    document.body.appendChild(a)
    a.click()
    a.remove()
  }
  async function copyImage() {
    try {
      const res = await fetch(url)
      if (!res.ok) throw new Error('image fetch failed')
      const blob = await res.blob()
      const pngBlob = blob.type === 'image/png' ? blob : new Blob([blob], { type: blob.type || 'image/png' })
      await navigator.clipboard.write([new ClipboardItem({ [pngBlob.type]: pngBlob })])
      notify('图片已复制')
    } catch {
      notify('复制图片失败，请下载后使用')
    }
  }
  const info: FileInfoData = {
    name: file.name,
    mime: file.mime,
    size: file.size,
    senderName: message.sender?.display_name || '我',
    createdAt: message.created_at,
  }
  const menuItems: ContextMenuItem[] = []
  if (isImage) {
    menuItems.push({ label: '查看原图', icon: '🔍', onClick: () => window.open(url, '_blank', 'noopener') })
    menuItems.push({ label: '复制图片', icon: '⧉', onClick: () => void copyImage() })
  } else if (isMedia) {
    menuItems.push({ label: '在新窗口打开', icon: '↗', onClick: () => window.open(url, '_blank', 'noopener') })
  }
  menuItems.push({ label: '下载文件', icon: '⬇', onClick: download })
  if (!isMedia) {
    menuItems.push({
      label: '复制文件名',
      icon: '⧉',
      onClick: async () => {
        try {
          await navigator.clipboard.writeText(file.name)
          notify('已复制文件名')
        } catch {
          notify('复制失败，请手动选择复制')
        }
      },
    })
  }
  menuItems.push({ label: '文件信息', icon: 'ℹ️', onClick: () => onFileInfo(info, downloadUrl) })
  return (
    <div className={`file-msg${isImage ? ' is-image' : ''}${isMedia ? ' is-media' : ''}`}>
      {isImage && (
        <a className="file-image-wrap" href={url} target="_blank" rel="noreferrer" onContextMenu={handleContextMenu}>
          <img className="file-image" src={url} alt="图片" loading="lazy" />
        </a>
      )}
      {isVideo && (
        <video
          className="file-video"
          src={url}
          controls
          preload="metadata"
          playsInline
          onLoadedMetadata={onMediaMeta}
          onContextMenu={handleContextMenu}
        />
      )}
      {isAudio && (
        <audio
          className="file-audio"
          src={url}
          controls
          preload="metadata"
          onLoadedMetadata={onMediaMeta}
          onContextMenu={handleContextMenu}
        />
      )}
      {!isMedia && (
        <div className="file-card" onContextMenu={handleContextMenu}>
          <div className="file-icon">{icon}</div>
          <div className="file-info">
            <div className="file-name" title={file.name}>
              {file.name}
            </div>
            <div className="file-size">
              {formatSize(file.size)}
              {(isVideo || isAudio) && duration !== null ? ` · ${formatDuration(duration)}` : ''}
            </div>
          </div>
          <a className="file-download" href={downloadUrl} title="下载" download={file.name}>
            ⬇
          </a>
        </div>
      )}
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menuItems} onClose={() => setMenu(null)} />}
    </div>
  )
}

function MeetingDocMessage({
  message,
  me,
  highlighted,
  onOpenDoc,
  onOpenProfile,
}: {
  message: Message
  me: User
  highlighted: boolean
  onOpenDoc: (docId: string) => void
  onOpenProfile: (userId: string) => void
}) {
  const c = message.content || {}
  const mentions: { id: string; name: string }[] = Array.isArray(c.mentions)
    ? (c.mentions as { id: string; name: string }[]).filter((x) => x && typeof x.id === 'string' && typeof x.name === 'string')
    : []
  const docId = typeof c.doc_id === 'string' ? c.doc_id : ''
  const mentionsMe = mentions.some((x) => x.id === me.id)
  return (
    <div className={`meeting-doc-card${highlighted ? ' highlight' : ''}${mentionsMe ? ' mention-me' : ''}`}>
      <div className="meeting-doc-head">
        <span className="meeting-doc-icon">📄</span>
        <div className="meeting-doc-head-text">
          <div className="meeting-doc-title">{c.title || c.meeting_title || '会议文档'}</div>
          <div className="meeting-doc-sub">会议文档 · {Number(c.transcript_count) || 0} 条发言记录</div>
        </div>
        <button
          type="button"
          className="btn btn-primary btn-sm"
          disabled={!docId}
          onClick={() => docId && onOpenDoc(docId)}
        >
          查看文档
        </button>
      </div>
      {c.summary_excerpt && (
        <div className="meeting-doc-excerpt">
          <RichText
            text={String(c.summary_excerpt)}
            mentions={mentions}
            currentUserId={me.id}
            onMentionClick={onOpenProfile}
          />
        </div>
      )}
      {mentions.length > 0 && (
        <div className="meeting-doc-mentions">
          <span className="meeting-doc-mentions-label">参会人：</span>
          {mentions.map((m) => (
            <button
              type="button"
              key={m.id}
              className={`mention clickable${m.id === me.id ? ' mention-me' : ''}`}
              title={`查看 ${m.name} 的资料`}
              onClick={() => onOpenProfile(m.id)}
            >
              @{m.name}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

function MeetingCard({ message, onJoin }: { message: Message; onJoin: (meetingId: string) => Promise<void> }) {
  const info = message.content || {}
  const meetingId: string = info.meeting_id
  const [status, setStatus] = useState<'active' | 'ended' | 'unknown'>('active')
  const [joining, setJoining] = useState(false)

  useEffect(() => {
    let alive = true
    api
      .getMeeting(meetingId)
      .then((m) => {
        if (alive) setStatus(m.status)
      })
      .catch(() => {
        if (alive) setStatus('unknown')
      })
    const off = realtime.addListener((ev) => {
      if (ev.type === 'meeting.updated' && ev.data?.meeting_id === meetingId) {
        setStatus(ev.data.status)
      } else if (ev.type === 'meeting.started' && ev.data?.id === meetingId) {
        setStatus(ev.data.status)
      }
    })
    return () => {
      alive = false
      off()
    }
  }, [meetingId])

  async function join() {
    setJoining(true)
    try {
      await onJoin(meetingId)
    } catch {
      // toast handled by parent
    } finally {
      setJoining(false)
    }
  }

  return (
    <div className="meeting-card">
      <div className="meeting-card-icon">🎥</div>
      <div className="meeting-card-info">
        <div className="meeting-card-title">会议</div>
        <div className="meeting-card-sub">会议 · {status === 'ended' ? '已结束' : status === 'unknown' ? '不可用' : '进行中'}</div>
      </div>
      {status === 'active' && (
        <button className="btn btn-primary btn-sm" disabled={joining} onClick={join}>
          {joining ? '加入中…' : '加入'}
        </button>
      )}
    </div>
  )
}
