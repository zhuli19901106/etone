import React from 'react'

export interface MentionContext {
  mentions?: { id: string; name: string }[]
  currentUserId?: string
  onMentionClick?: (userId: string) => void
  onOpenDoc?: (docId: string) => void
}

const INLINE_MARKERS: { marker: string; kind: 'bolditalic' | 'bold' | 'underline' | 'strike' | 'italic' }[] = [
  { marker: '***', kind: 'bolditalic' },
  { marker: '**', kind: 'bold' },
  { marker: '__', kind: 'underline' },
  { marker: '~~', kind: 'strike' },
  { marker: '*', kind: 'italic' },
]

function renderInline(text: string, keyPrefix = '', ctx: MentionContext = {}): React.ReactNode[] {
  const nodes: React.ReactNode[] = []
  let buf = ''
  let key = 0
  const pushText = (s: string) => {
    if (s) buf += s
  }
  const flush = () => {
    if (!buf) return
    nodes.push(buf)
    buf = ''
  }
  const pushNode = (node: React.ReactNode) => {
    flush()
    nodes.push(node)
  }
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    // Inline code
    if (ch === '`') {
      const end = text.indexOf('`', i + 1)
      if (end > i + 1) {
        pushNode(
          <code className="md-inline-code" key={`${keyPrefix}c${key++}`}>
            {text.slice(i + 1, end)}
          </code>,
        )
        i = end + 1
        continue
      }
    }
    // Links [label](https://...) and internal mentions [@Name](etone://user|doc/id)
    if (ch === '[') {
      const close = text.indexOf('](', i + 1)
      if (close > i + 1) {
        const end = text.indexOf(')', close + 2)
        if (end > close + 2) {
          const href = text.slice(close + 2, end)
          const label = text.slice(i + 1, close).replace(/^@/, '')
          const docId = href.startsWith('etone://doc/') ? href.slice('etone://doc/'.length) : ''
          const userId = href.startsWith('etone://user/') ? href.slice('etone://user/'.length) : ''
          if (/^https?:\/\//i.test(href)) {
            pushNode(
              <a key={`${keyPrefix}l${key++}`} href={href} target="_blank" rel="noreferrer">
                {renderInline(text.slice(i + 1, close), `${keyPrefix}l${key}-`, ctx)}
              </a>,
            )
            i = end + 1
            continue
          }
          if (docId) {
            const cls = 'mention clickable doc-link'
            pushNode(
              ctx.onOpenDoc ? (
                <button
                  key={`${keyPrefix}d${key++}`}
                  type="button"
                  className={cls}
                  onClick={() => ctx.onOpenDoc?.(docId)}
                >
                  @{label}
                </button>
              ) : (
                <span key={`${keyPrefix}d${key++}`} className={cls}>
                  @{label}
                </span>
              ),
            )
            i = end + 1
            continue
          }
          if (userId) {
            const cls = `mention clickable${userId === ctx.currentUserId ? ' mention-me' : ''}`
            pushNode(
              ctx.onMentionClick ? (
                <button
                  key={`${keyPrefix}u${key++}`}
                  type="button"
                  className={cls}
                  onClick={() => ctx.onMentionClick?.(userId)}
                >
                  @{label}
                </button>
              ) : (
                <span key={`${keyPrefix}u${key++}`} className={cls}>
                  @{label}
                </span>
              ),
            )
            i = end + 1
            continue
          }
        }
      }
    }
    // @mentions: known member names become clickable chips (highlighting the current user)
    if (ch === '@' && i + 1 < text.length && !/\s/.test(text[i + 1]) && text[i + 1] !== '@') {
      const known = (ctx.mentions || [])
        .filter((m) => m && m.name && text.startsWith('@' + m.name, i))
        .sort((a, b) => b.name.length - a.name.length)[0]
      if (known) {
        const cls = `mention clickable${known.id === ctx.currentUserId ? ' mention-me' : ''}`
        const content = `@${known.name}`
        pushNode(
          ctx.onMentionClick ? (
            <button
              type="button"
              key={`${keyPrefix}m${key++}`}
              className={cls}
              title={`查看 ${known.name} 的资料`}
              onClick={() => ctx.onMentionClick?.(known.id)}
            >
              {content}
            </button>
          ) : (
            <span key={`${keyPrefix}m${key++}`} className={cls}>
              {content}
            </span>
          ),
        )
        i += 1 + known.name.length
        continue
      }
      let end = i + 1
      while (end < text.length && !/\s/.test(text[end]) && text[end] !== '@') end++
      pushNode(
        <span key={`${keyPrefix}m${key++}`} className="mention">
          {text.slice(i, end)}
        </span>,
      )
      i = end
      continue
    }
    // Emphasis markers (supports nesting via recursion)
    let matched = false
    for (const { marker, kind } of INLINE_MARKERS) {
      if (!text.startsWith(marker, i)) continue
      const start = i + marker.length
      if (start >= text.length) continue
      // find first non-empty closing marker
      let search = start
      let end = -1
      while (search < text.length) {
        const found = text.indexOf(marker, search)
        if (found <= start) {
          search = found + marker.length
          continue
        }
        // single '*' italic should not span newlines
        if (kind === 'italic' && text.slice(start, found).includes('\n')) break
        end = found
        break
      }
      if (end <= start) continue
      const inner = text.slice(start, end)
      if (!inner || inner.trim() === '') continue
      const content = renderInline(inner, `${keyPrefix}${kind}${key}-`, ctx)
      let node: React.ReactNode
      if (kind === 'bolditalic') {
        node = (
          <strong key={`${keyPrefix}bi${key++}`}>
            <em>{content}</em>
          </strong>
        )
      } else if (kind === 'bold') {
        node = <strong key={`${keyPrefix}b${key++}`}>{content}</strong>
      } else if (kind === 'underline') {
        node = <u key={`${keyPrefix}u${key++}`}>{content}</u>
      } else if (kind === 'strike') {
        node = <del key={`${keyPrefix}s${key++}`}>{content}</del>
      } else {
        node = <em key={`${keyPrefix}i${key++}`}>{content}</em>
      }
      pushNode(node)
      i = end + marker.length
      matched = true
      break
    }
    if (matched) continue
    pushText(ch)
    i++
  }
  flush()
  return nodes
}

/** Lightweight markdown-ish renderer safe for plain text messages (no HTML injection). */
export function RichText({
  text,
  mentions,
  currentUserId,
  onMentionClick,
  onOpenDoc,
}: {
  text: string
  mentions?: { id: string; name: string }[]
  currentUserId?: string
  onMentionClick?: (userId: string) => void
  onOpenDoc?: (docId: string) => void
}) {
  const ctx: MentionContext = { mentions, currentUserId, onMentionClick, onOpenDoc }
  const lines = text.split('\n')
  const blocks: React.ReactNode[] = []
  let inCode = false
  let codeLines: string[] = []
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx]
    const trimmed = line.trim()
    if (trimmed.startsWith('```')) {
      if (!inCode) {
        inCode = true
        codeLines = []
      } else {
        const joined = codeLines.join('\n')
        blocks.push(
          <pre className="md-code" key={`code${idx}`}>
            <code>{joined}</code>
          </pre>,
        )
        inCode = false
        codeLines = []
      }
      continue
    }
    if (inCode) {
      codeLines.push(line)
      continue
    }
    if (trimmed === '') {
      blocks.push(<div className="md-gap" key={`gap${idx}`} />)
      continue
    }
    if (/^---+$/.test(trimmed)) {
      blocks.push(<hr className="md-hr" key={`hr${idx}`} />)
      continue
    }
    if (/^\|.*\|$/.test(trimmed) && idx + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[idx + 1])) {
      const splitRow = (l: string) => {
        let s = l.trim()
        if (s.startsWith('|')) s = s.slice(1)
        if (s.endsWith('|')) s = s.slice(0, -1)
        return s.split('|').map((x) => x.trim())
      }
      const headers = splitRow(lines[idx])
      const rows: string[][] = []
      let j = idx + 2
      while (j < lines.length && /^\s*\|.*\|\s*$/.test(lines[j])) {
        rows.push(splitRow(lines[j]))
        j++
      }
      blocks.push(
        <table className="md-table" key={`tbl${idx}`}>
          <thead>
            <tr>
              {headers.map((h, ci) => (
                <th key={ci}>{renderInline(h, `${idx}-th${ci}-`, ctx)}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, ri) => (
              <tr key={ri}>
                {headers.map((_, ci) => (
                  <td key={ci}>{renderInline(row[ci] || '', `${idx}-td${ri}-${ci}-`, ctx)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>,
      )
      idx = j - 1
      continue
    }
    const heading = trimmed.match(/^(#{1,3})\s+(.*)$/)
    if (heading) {
      blocks.push(
        <div className={`md-heading md-h${heading[1].length}`} key={idx}>
          {renderInline(heading[2], `${idx}-`, ctx)}
        </div>,
      )
      continue
    }
    if (/^>\s?/.test(trimmed)) {
      blocks.push(
        <blockquote className="md-quote" key={idx}>
          {renderInline(trimmed.replace(/^>\s?/, ''), `${idx}-`, ctx)}
        </blockquote>,
      )
      continue
    }
    if (/^[-*]\s+/.test(trimmed)) {
      const checklist = trimmed.match(/^[-*]\s+\[([ xX])\]\s+(.*)$/)
      if (checklist) {
        const done = checklist[1].toLowerCase() === 'x'
        blocks.push(
          <div className={done ? 'md-li md-task-done' : 'md-li'} key={idx}>
            <span className="md-bullet">{done ? '☑' : '☐'}</span>
            <span>{renderInline(checklist[2], `${idx}-`, ctx)}</span>
          </div>,
        )
        continue
      }
      blocks.push(
        <div className="md-li" key={idx}>
          <span className="md-bullet">•</span>
          <span>{renderInline(trimmed.replace(/^[-*]\s+/, ''), `${idx}-`, ctx)}</span>
        </div>,
      )
      continue
    }
    if (/^\d+\.\s+/.test(trimmed)) {
      const num = trimmed.match(/^(\d+)\.\s+/)?.[1] || '1'
      blocks.push(
        <div className="md-li" key={idx}>
          <span className="md-bullet">{num}.</span>
          <span>{renderInline(trimmed.replace(/^\d+\.\s+/, ''), `${idx}-`, ctx)}</span>
        </div>,
      )
      continue
    }
    blocks.push(
      <div className="md-line" key={idx}>
        {renderInline(line, `${idx}-`, ctx)}
      </div>,
    )
  }
  if (inCode) {
    const joined = codeLines.join('\n')
    blocks.push(
      <pre className="md-code" key="code-tail">
        <code>{joined}</code>
      </pre>,
    )
  }
  return <div className="rich-text">{blocks}</div>
}
