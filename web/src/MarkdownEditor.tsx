import { useEffect, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent } from 'react'
import { api } from './api'
import { htmlToMarkdown } from './richpaste'
import { markdownToHtml } from './markdown'
import type { DocNodeSummary, OrgMember } from './types'

interface Props {
  value: string
  onChange: (markdown: string) => void
  orgMembers: OrgMember[]
  currentUserId?: string
  onOpenProfile?: (userId: string) => void
  onOpenDoc?: (docId: string) => void
}

type BlockKind = 'p' | 'h1' | 'h2' | 'h3'

const BLOCK_OPTIONS: { value: BlockKind; label: string }[] = [
  { value: 'p', label: '正文' },
  { value: 'h1', label: '一级标题' },
  { value: 'h2', label: '二级标题' },
  { value: 'h3', label: '三级标题' },
]

export function MarkdownEditor({ value, onChange, orgMembers, currentUserId, onOpenProfile, onOpenDoc }: Props) {
  const editableRef = useRef<HTMLDivElement | null>(null)
  const lastEmittedRef = useRef('')
  const [block, setBlock] = useState<BlockKind>('p')
  const [mentionOpen, setMentionOpen] = useState(false)
  const [mentionQuery, setMentionQuery] = useState('')
  const [mentionPos, setMentionPos] = useState({ x: 0, y: 0 })
  const [mentionDocs, setMentionDocs] = useState<DocNodeSummary[]>([])
  const mentionRangeRef = useRef<Range | null>(null)
  const mentionQueryRef = useRef('')
  mentionQueryRef.current = mentionQuery
  const [tableOpen, setTableOpen] = useState(false)
  const [tableHover, setTableHover] = useState({ rows: 3, cols: 3 })
  const tableRangeRef = useRef<Range | null>(null)

  useEffect(() => {
    const el = editableRef.current
    if (!el) return
    if (value !== lastEmittedRef.current || !el.innerHTML) {
      el.innerHTML = markdownToHtml(value || '') || '<p><br></p>'
      lastEmittedRef.current = value
    }
  }, [value])

  useEffect(() => {
    if (!mentionOpen) return
    let alive = true
    const timer = window.setTimeout(() => {
      api
        .searchDocs(mentionQuery.trim())
        .then((res) => {
          if (alive) setMentionDocs((res || []).slice(0, 6))
        })
        .catch(() => {
          if (alive) setMentionDocs([])
        })
    }, 180)
    return () => {
      alive = false
      window.clearTimeout(timer)
    }
  }, [mentionOpen, mentionQuery])

  const people = useMemo(() => {
    const q = mentionQuery.trim().toLowerCase()
    return orgMembers
      .filter((m) => !q || m.display_name.toLowerCase().includes(q) || m.username.toLowerCase().includes(q))
      .slice(0, 6)
  }, [mentionQuery, orgMembers])

  function sync() {
    const el = editableRef.current
    if (!el) return
    const md = htmlToMarkdown(el.innerHTML)
    if (md === lastEmittedRef.current) return
    lastEmittedRef.current = md
    onChange(md)
  }

  function focusEditable() {
    editableRef.current?.focus()
  }

  useEffect(() => {
    function onSelectionChange() {
      const sel = window.getSelection()
      if (!sel || !sel.anchorNode || !editableRef.current?.contains(sel.anchorNode)) return
      let node: Node | null = sel.anchorNode
      let tag = 'p'
      while (node && node !== editableRef.current) {
        if (node.nodeType === Node.ELEMENT_NODE) {
          const t = (node as HTMLElement).tagName.toLowerCase()
          if (t === 'h1' || t === 'h2' || t === 'h3') {
            tag = t
            break
          }
          if (/^(p|div|li|blockquote|pre)$/.test(t)) {
            tag = 'p'
            break
          }
        }
        node = node.parentNode
      }
      setBlock(tag as BlockKind)
    }
    document.addEventListener('selectionchange', onSelectionChange)
    return () => document.removeEventListener('selectionchange', onSelectionChange)
  }, [])

  function placeCaretAtEnd(el: Node) {
    const sel = window.getSelection()
    if (!sel) return
    const range = document.createRange()
    range.selectNodeContents(el)
    range.collapse(false)
    sel.removeAllRanges()
    sel.addRange(range)
  }

  function currentBlock(): HTMLElement | null {
    const sel = window.getSelection()
    if (!sel || !sel.rangeCount) return null
    let node: Node | null = sel.anchorNode
    while (node && node !== editableRef.current) {
      if (node.nodeType === Node.ELEMENT_NODE) {
        const tag = (node as HTMLElement).tagName
        if (/^(P|DIV|H1|H2|H3|H4|LI|BLOCKQUOTE|PRE)$/.test(tag)) return node as HTMLElement
      }
      node = node.parentNode
    }
    return null
  }

  function newParagraphAfter(el: Node) {
    const p = document.createElement('p')
    p.innerHTML = '<br>'
    el.parentNode?.insertBefore(p, el.nextSibling)
    placeCaretAtEnd(p)
    return p
  }

  function newListItem(list: HTMLElement) {
    const li = document.createElement('li')
    if (list.classList.contains('task-list') || list.querySelector('.task-box')) {
      li.className = 'task-item'
      li.innerHTML = '<span class="task-box" contenteditable="false" data-checked="false">☐</span>&nbsp;'
    } else {
      li.innerHTML = '<br>'
    }
    list.appendChild(li)
    placeCaretAtEnd(li)
    return li
  }

  function exitListToParagraph(li: HTMLElement) {
    const list = li.parentElement
    const p = document.createElement('p')
    p.innerHTML = '<br>'
    if (!list) {
      li.replaceWith(p)
      placeCaretAtEnd(p)
      return
    }
    const hasOtherItems = Array.from(list.children).some((el) => el !== li)
    li.remove()
    if (!hasOtherItems) {
      list.replaceWith(p)
    } else {
      list.parentNode?.insertBefore(p, list.nextSibling)
    }
    placeCaretAtEnd(p)
  }

  // Convert markdown shortcuts typed at the start of a line: # / ## / ###,
  // -, 1., >, [] checkboxes. Triggered on Space and Enter.
  function tryConvertMarkdownBlock(block: HTMLElement, continueAfter: boolean, onSpace = false): boolean {
    const raw = (block.textContent || '').replace(/\u00a0/g, ' ')
    let mdLine = ''
    let kind: 'heading' | 'ul' | 'ol' | 'quote' | 'task' | null = null
    let m: RegExpExecArray | null
    if ((m = /^(#{1,3})\s+(.*)$/.exec(raw))) {
      mdLine = `${m[1]} ${m[2]}`
      kind = 'heading'
    } else if ((m = /^[-*]\s+\[([ xX]?)\]\s*(.*)$/.exec(raw)) || (m = /^\[([ xX]?)\]\s*(.*)$/.exec(raw))) {
      if (onSpace && !/^\[[ xX]?\]\s*$/.test(raw)) return false
      const checked = (m[1] || '').toLowerCase() === 'x' ? 'x' : ' '
      mdLine = `- [${checked}] ${m[2] || ''}`
      kind = 'task'
    } else if ((m = /^[-*]\s+(.*)$/.exec(raw))) {
      mdLine = `- ${m[1]}`
      kind = 'ul'
    } else if ((m = /^(\d+)\.\s+(.*)$/.exec(raw))) {
      mdLine = `1. ${m[2]}`
      kind = 'ol'
    } else if ((m = /^>\s?(.*)$/.exec(raw))) {
      mdLine = `> ${m[1]}`
      kind = 'quote'
    }
    if (onSpace) {
      // On Space the trailing space hasn't been inserted by the browser yet.
      if (raw === '#') {
        mdLine = '# '
        kind = 'heading'
      } else if (raw === '##') {
        mdLine = '## '
        kind = 'heading'
      } else if (raw === '###') {
        mdLine = '### '
        kind = 'heading'
      } else if (raw === '-' || raw === '*') {
        mdLine = '- '
        kind = 'ul'
      } else if (raw === '>') {
        mdLine = '> '
        kind = 'quote'
      } else if (/^\d+\.$/.test(raw)) {
        mdLine = '1. '
        kind = 'ol'
      } else if (raw === '[]' || raw === '[ ]') {
        mdLine = '- [ ] '
        kind = 'task'
      }
    }
    if (!mdLine || !kind) return false
    const temp = document.createElement('div')
    temp.innerHTML = markdownToHtml(mdLine)
    const newEl = temp.firstElementChild as HTMLElement | null
    if (!newEl) return false
    block.replaceWith(newEl)
    if (onSpace || !continueAfter) {
      if (kind === 'ul' || kind === 'ol' || kind === 'task') {
        let li = newEl.tagName === 'LI' ? newEl : newEl.querySelector('li')
        if (li && !(li.textContent || '').trim()) li.innerHTML = '<br>'
        placeCaretAtEnd(li || newEl)
      } else {
        if (!(newEl.textContent || '').trim()) newEl.innerHTML = '<br>'
        placeCaretAtEnd(newEl)
      }
      setBlock(kind === 'heading' ? ((newEl.tagName.toLowerCase() as BlockKind) || 'p') : 'p')
      return true
    }
    if (kind === 'heading' || kind === 'quote') {
      newParagraphAfter(newEl)
    } else {
      // ul / ol / task list: add a fresh list item to continue the list
      const list = newEl.tagName === 'UL' || newEl.tagName === 'OL' ? newEl : newEl.querySelector('ul,ol')
      if (list) newListItem(list as HTMLElement)
      else newParagraphAfter(newEl)
    }
    return true
  }

  function exec(cmd: string, arg?: string) {
    focusEditable()
    try {
      document.execCommand(cmd, false, arg)
    } catch {
      // ignore
    }
    sync()
  }

  function applyBlock(next: BlockKind) {
    setBlock(next)
    exec('formatBlock', `<${next}>`)
  }

  function insertTask() {
    focusEditable()
    try {
      document.execCommand(
        'insertHTML',
        false,
        '<ul class="task-list"><li class="task-item"><span class="task-box" contenteditable="false" data-checked="false">☐</span> 待办事项</li></ul><p><br></p>',
      )
    } catch {
      // ignore
    }
    sync()
  }

  function insertLink() {
    const url = window.prompt('输入链接地址（https://...）')
    if (!url) return
    if (!/^https?:\/\//i.test(url.trim())) return
    focusEditable()
    const sel = window.getSelection()
    if (sel && sel.isCollapsed) {
      try {
        document.execCommand(
          'insertHTML',
          false,
          `<a href="${url.trim().replace(/"/g, '')}" target="_blank" rel="noreferrer">${url.trim()}</a>`,
        )
      } catch {
        // ignore
      }
    } else {
      try {
        document.execCommand('createLink', false, url.trim())
      } catch {
        // ignore
      }
    }
    sync()
  }

  function detectMention() {
    const sel = window.getSelection()
    if (!sel || !sel.rangeCount || !sel.isCollapsed) {
      closeMention()
      return
    }
    const range = sel.getRangeAt(0)
    const node = range.startContainer
    if (node.nodeType !== Node.TEXT_NODE) {
      closeMention()
      return
    }
    const before = (node.textContent || '').slice(0, range.startOffset)
    const m = /@([^\s@]{0,30})$/.exec(before)
    if (!m) {
      closeMention()
      return
    }
    mentionRangeRef.current = range.cloneRange()
    setMentionQuery(m[1])
    const rect = range.getBoundingClientRect()
    setMentionPos({ x: Math.min(rect.left, window.innerWidth - 320), y: Math.min(rect.bottom + 6, window.innerHeight - 280) })
    setMentionOpen(true)
  }

  function closeMention() {
    setMentionOpen(false)
    setMentionQuery('')
  }

  function onInput() {
    detectMention()
    sync()
  }

  function insertMention(kind: 'user' | 'doc', id: string, name: string) {
    const range = mentionRangeRef.current
    const queryLen = mentionQueryRef.current.length + 1
    focusEditable()
    const sel = window.getSelection()
    if (range && sel) {
      sel.removeAllRanges()
      sel.addRange(range)
      const cur = sel.getRangeAt(0)
      if (cur.startContainer.nodeType === Node.TEXT_NODE) {
        const textNode = cur.startContainer
        const start = Math.max(0, cur.startOffset - queryLen)
        const del = document.createRange()
        del.setStart(textNode, start)
        del.setEnd(textNode, cur.startOffset)
        del.deleteContents()
        const after = document.createRange()
        after.setStart(textNode, start)
        after.collapse(true)
        sel.removeAllRanges()
        sel.addRange(after)
      }
    }
    const cls = kind === 'doc' ? 'mention clickable doc-link' : `mention clickable${id === currentUserId ? ' mention-me' : ''}`
    const attr = kind === 'doc' ? `data-mention-doc="${id}"` : `data-mention-user="${id}"`
    const html = `<span class="${cls}" contenteditable="false" ${attr}>@${name.replace(/</g, '&lt;')}</span>&nbsp;`
    try {
      document.execCommand('insertHTML', false, html)
    } catch {
      // ignore
    }
    closeMention()
    sync()
  }

  function onClick(e: React.MouseEvent<HTMLDivElement>) {
    const target = e.target as HTMLElement
    const mentionUser = target?.closest?.('[data-mention-user]') as HTMLElement | null
    if (mentionUser) {
      e.preventDefault()
      const uid = mentionUser.getAttribute('data-mention-user')
      if (uid) onOpenProfile?.(uid)
      return
    }
    const mentionDoc = target?.closest?.('[data-mention-doc]') as HTMLElement | null
    if (mentionDoc) {
      e.preventDefault()
      const did = mentionDoc.getAttribute('data-mention-doc')
      if (did) onOpenDoc?.(did)
      return
    }
    if (target?.classList?.contains('task-box')) {
      const checked = target.getAttribute('data-checked') === 'true'
      const next = !checked
      target.setAttribute('data-checked', next ? 'true' : 'false')
      target.textContent = next ? '☑' : '☐'
      const li = target.closest('li')
      if (li) li.classList.toggle('done', next)
      sync()
    }
  }

  function onPaste(e: ClipboardEvent<HTMLDivElement>) {
    const cd = e.clipboardData
    if (!cd) return
    if (cd.files && cd.files.length > 0) return
    const html = cd.getData('text/html')
    const plain = cd.getData('text/plain') || ''
    e.preventDefault()
    let clean = ''
    if (html && html.trim()) {
      try {
        clean = markdownToHtml(htmlToMarkdown(html))
      } catch {
        clean = markdownToHtml(plain)
      }
    } else {
      clean = markdownToHtml(plain)
    }
    if (!clean) return
    focusEditable()
    try {
      document.execCommand('insertHTML', false, clean)
    } catch {
      // ignore
    }
    sync()
  }

  function openTablePicker() {
    if (!tableOpen) {
      const sel = window.getSelection()
      if (sel && sel.rangeCount && editableRef.current?.contains(sel.anchorNode)) {
        tableRangeRef.current = sel.getRangeAt(0).cloneRange()
      } else {
        tableRangeRef.current = null
      }
    }
    setTableHover({ rows: 3, cols: 3 })
    setTableOpen((v) => !v)
  }

  function insertTable(rows: number, cols: number) {
    setTableOpen(false)
    focusEditable()
    const range = tableRangeRef.current
    const sel = window.getSelection()
    if (range && sel) {
      sel.removeAllRanges()
      sel.addRange(range)
    }
    let html = '<table><thead><tr>' + '<th><br></th>'.repeat(cols) + '</tr></thead><tbody>'
    for (let r = 1; r < rows; r++) html += '<tr>' + '<td><br></td>'.repeat(cols) + '</tr>'
    html += '</tbody></table><p><br></p>'
    try {
      document.execCommand('insertHTML', false, html)
    } catch {
      // ignore
    }
    sync()
  }

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (e.key === 'Escape') {
      if (mentionOpen) closeMention()
      if (tableOpen) setTableOpen(false)
      return
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      const block = currentBlock()
      if (!block) return
      const tag = block.tagName.toLowerCase()
      if (tag === 'p' || tag === 'div') {
        if (tryConvertMarkdownBlock(block, true)) {
          e.preventDefault()
          sync()
          return
        }
        return
      }
      if (tag === 'h1' || tag === 'h2' || tag === 'h3' || tag === 'h4' || tag === 'blockquote' || tag === 'pre') {
        e.preventDefault()
        newParagraphAfter(block)
        sync()
        return
      }
      if (tag === 'li') {
        const content = (block.textContent || '').replace(/[☐☑\u00a0\s]/g, '')
        if (!content) {
          e.preventDefault()
          exitListToParagraph(block)
          sync()
          return
        }
        const list = block.parentElement
        if (list) {
          e.preventDefault()
          newListItem(list)
          sync()
        }
        return
      }
      return
    }
    if (e.key === ' ' && !mentionOpen) {
      const block = currentBlock()
      if (block && /^(p|div)$/i.test(block.tagName)) {
        const text = block.textContent || ''
        if (/^(#{1,3}|[-*]|>|\d+\.|\[\s?\]|\[[xX]?\])$/.test(text)) {
          if (tryConvertMarkdownBlock(block, false, true)) {
            e.preventDefault()
            sync()
          }
        }
      }
    }
  }

  return (
    <div className="wysiwyg-shell">
      <div className="wysiwyg-toolbar">
        <button type="button" title="撤销" onMouseDown={(e) => e.preventDefault()} onClick={() => exec('undo')}>
          ↶
        </button>
        <button type="button" title="重做" onMouseDown={(e) => e.preventDefault()} onClick={() => exec('redo')}>
          ↷
        </button>
        <span className="wysiwyg-sep" />
        <select
          className="wysiwyg-block"
          value={block}
          title="段落样式"
          onChange={(e) => applyBlock(e.target.value as BlockKind)}
        >
          {BLOCK_OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
        <span className="wysiwyg-sep" />
        <button type="button" title="加粗 (Ctrl+B)" onMouseDown={(e) => e.preventDefault()} onClick={() => exec('bold')}>
          <b>B</b>
        </button>
        <button type="button" title="斜体 (Ctrl+I)" onMouseDown={(e) => e.preventDefault()} onClick={() => exec('italic')}>
          <i>I</i>
        </button>
        <button type="button" title="下划线 (Ctrl+U)" onMouseDown={(e) => e.preventDefault()} onClick={() => exec('underline')}>
          <u>U</u>
        </button>
        <button type="button" title="删除线" onMouseDown={(e) => e.preventDefault()} onClick={() => exec('strikeThrough')}>
          <s>S</s>
        </button>
        <span className="wysiwyg-sep" />
        <button type="button" title="无序列表" onMouseDown={(e) => e.preventDefault()} onClick={() => exec('insertUnorderedList')}>
          •≡
        </button>
        <button type="button" title="有序列表" onMouseDown={(e) => e.preventDefault()} onClick={() => exec('insertOrderedList')}>
          1≡
        </button>
        <button type="button" title="待办列表" onMouseDown={(e) => e.preventDefault()} onClick={insertTask}>
          ☑
        </button>
        <button type="button" title="引用" onMouseDown={(e) => e.preventDefault()} onClick={() => exec('formatBlock', '<blockquote>')}>
          ❝
        </button>
        <button type="button" title="代码块" onMouseDown={(e) => e.preventDefault()} onClick={() => exec('formatBlock', '<pre>')}>
          {'{}'}
        </button>
        <button type="button" title="分隔线" onMouseDown={(e) => e.preventDefault()} onClick={() => exec('insertHorizontalRule')}>
          —
        </button>
        <button type="button" title="链接" onMouseDown={(e) => e.preventDefault()} onClick={insertLink}>
          🔗
        </button>
        <button
          type="button"
          title="插入表格"
          className={tableOpen ? 'active' : ''}
          onMouseDown={(e) => e.preventDefault()}
          onClick={openTablePicker}
        >
          ▦ 表格
        </button>
        <span className="wysiwyg-tip">输入 @ 可提及成员或文档</span>
      </div>
      {tableOpen && (
        <div
          className="wysiwyg-table-pop"
          onMouseDown={(e) => e.preventDefault()}
          onMouseLeave={() => setTableHover({ rows: 3, cols: 3 })}
        >
          <div className="wysiwyg-table-pop-label">
            插入表格：{tableHover.rows} 行 × {tableHover.cols} 列
          </div>
          <div className="wysiwyg-table-grid">
            {Array.from({ length: 6 }).map((_, ri) =>
              Array.from({ length: 6 }).map((__, ci) => {
                const r = ri + 1
                const c = ci + 1
                const on = r <= tableHover.rows && c <= tableHover.cols
                return (
                  <button
                    key={`${r}-${c}`}
                    type="button"
                    className={on ? 'on' : ''}
                    onMouseEnter={() => setTableHover({ rows: r, cols: c })}
                    onClick={() => insertTable(r, c)}
                    aria-label={`${r} 行 ${c} 列`}
                  />
                )
              }),
            )}
          </div>
        </div>
      )}
      <div
        ref={editableRef}
        className="docs-wysiwyg"
        contentEditable
        suppressContentEditableWarning
        data-placeholder="输入正文内容，或输入 / 查看格式提示…"
        onInput={onInput}
        onKeyDown={onKeyDown}
        onKeyUp={detectMention}
        onMouseUp={detectMention}
        onBlur={() => window.setTimeout(() => setMentionOpen(false), 150)}
        onClick={onClick}
        onPaste={onPaste}
      />
      {mentionOpen && (
        <div
          className="doc-mention-menu"
          style={{ left: mentionPos.x, top: mentionPos.y }}
          onMouseDown={(e) => e.preventDefault()}
        >
          <div className="doc-mention-section">人</div>
          {people.length === 0 && <div className="doc-mention-empty">没有匹配的成员</div>}
          {people.map((m) => (
            <button
              type="button"
              key={m.id}
              className="doc-mention-item"
              onClick={() => insertMention('user', m.id, m.display_name)}
            >
              <span className="doc-mention-avatar" style={{ background: m.avatar_color || '#3370ff' }}>
                {(m.display_name || '?').slice(0, 1)}
              </span>
              <span className="doc-mention-name">@{m.display_name}</span>
              <span className="doc-mention-sub">@{m.username}</span>
            </button>
          ))}
          <div className="doc-mention-section">云文档</div>
          {mentionDocs.length === 0 && <div className="doc-mention-empty">没有匹配的文档</div>}
          {mentionDocs.map((d) => (
            <button
              type="button"
              key={d.id}
              className="doc-mention-item"
              onClick={() => insertMention('doc', d.id, d.title)}
            >
              <span className="doc-mention-avatar doc">📄</span>
              <span className="doc-mention-name">@{d.title}</span>
              <span className="doc-mention-sub">{d.space_name}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
