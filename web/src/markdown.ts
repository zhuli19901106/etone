function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function renderInlineMd(text: string): string {
  let out = escapeHtml(text)
  // inline code placeholders to avoid formatting inside code
  const codes: string[] = []
  out = out.replace(/`([^`]+)`/g, (_m, code: string) => {
    codes.push(`<code>${code}</code>`)
    return `\u0000${codes.length - 1}\u0000`
  })
  // links [label](url) incl. internal mention links
  out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, rawLabel: string, href: string) => {
    const label = rawLabel.trim()
    const cleanHex = label.replace(/^@/, '')
    if (href.startsWith('etone://doc/')) {
      const id = href.slice('etone://doc/'.length)
      return `<span class="mention clickable doc-link" contenteditable="false" data-mention-doc="${escapeHtml(id)}">@${cleanHex}</span>`
    }
    if (href.startsWith('etone://user/')) {
      const id = href.slice('etone://user/'.length)
      return `<span class="mention clickable" contenteditable="false" data-mention-user="${escapeHtml(id)}">@${cleanHex}</span>`
    }
    if (/^https?:\/\//i.test(href)) {
      return `<a href="${href}" target="_blank" rel="noreferrer">${label}</a>`
    }
    return label
  })
  out = out
    .replace(/\*\*\*([^*]+)\*\*\*/g, '<strong><em>$1</em></strong>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/__([^_]+)__/g, '<u>$1</u>')
    .replace(/~~([^~]+)~~/g, '<del>$1</del>')
    .replace(/\*([^*\n]+)\*/g, '<em>$1</em>')
  out = out.replace(/\u0000(\d+)\u0000/g, (_m, i: string) => codes[Number(i)] || '')
  return out
}

/** Convert the app's Markdown subset into clean editable HTML (for WYSIWYG). */
export function markdownToHtml(md: string): string {
  const lines = (md || '').replace(/\r\n/g, '\n').split('\n')
  const out: string[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    const trimmed = line.trim()
    if (!trimmed) {
      i++
      continue
    }
    if (trimmed.startsWith('```')) {
      i++
      const code: string[] = []
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        code.push(lines[i])
        i++
      }
      i++
      out.push(`<pre><code>${escapeHtml(code.join('\n'))}</code></pre>`)
      continue
    }
    if (/^---+$/.test(trimmed)) {
      out.push('<hr>')
      i++
      continue
    }
    if (/^\s*\|.*\|\s*$/.test(line) && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1])) {
      const splitRow = (l: string) => {
        let s = l.trim()
        if (s.startsWith('|')) s = s.slice(1)
        if (s.endsWith('|')) s = s.slice(0, -1)
        return s.split('|').map((x) => x.trim())
      }
      const headers = splitRow(line)
      i += 2
      const rows: string[][] = []
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) {
        rows.push(splitRow(lines[i]))
        i++
      }
      out.push(
        `<table><thead><tr>${headers.map((h) => `<th>${renderInlineMd(h)}</th>`).join('')}</tr></thead><tbody>` +
          rows
            .map(
              (row) =>
                `<tr>${headers.map((_, ci) => `<td>${renderInlineMd(row[ci] || '')}</td>`).join('')}</tr>`,
            )
            .join('') +
          `</tbody></table>`,
      )
      continue
    }
    const heading = /^(#{1,4})\s+(.*)$/.exec(line)
    if (heading) {
      const level = heading[1].length
      out.push(`<h${level}>${renderInlineMd(heading[2])}</h${level}>`)
      i++
      continue
    }
    if (/^>\s?/.test(trimmed)) {
      const quote: string[] = []
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quote.push(renderInlineMd(lines[i].replace(/^\s*>\s?/, '')))
        i++
      }
      out.push(`<blockquote>${quote.join('<br>')}</blockquote>`)
      continue
    }
    const taskMatch = /^[-*]\s+\[([ xX]?)\]\s*(.*)$/.exec(trimmed)
    if (taskMatch) {
      const items: string[] = []
      while (i < lines.length) {
        const tm = /^[-*]\s+\[([ xX]?)\]\s*(.*)$/.exec(lines[i].trim())
        if (!tm) break
        const checked = (tm[1] || '').toLowerCase() === 'x'
        items.push(
          `<li class="task-item${checked ? ' done' : ''}"><span class="task-box" contenteditable="false" data-checked="${checked}">${checked ? '☑' : '☐'}</span> ${renderInlineMd(tm[2])}</li>`,
        )
        i++
      }
      out.push(`<ul class="task-list">${items.join('')}</ul>`)
      continue
    }
    if (/^[-*](\s+|$)/.test(trimmed)) {
      const items: string[] = []
      while (i < lines.length && /^\s*[-*](\s+|$)/.test(lines[i])) {
        items.push(`<li>${renderInlineMd(lines[i].replace(/^\s*[-*]\s*/, ''))}</li>`)
        i++
      }
      out.push(`<ul>${items.join('')}</ul>`)
      continue
    }
    if (/^\d+\.(\s+|$)/.test(trimmed)) {
      const items: string[] = []
      while (i < lines.length && /^\s*\d+\.(\s+|$)/.test(lines[i])) {
        items.push(`<li>${renderInlineMd(lines[i].replace(/^\s*\d+\.\s*/, ''))}</li>`)
        i++
      }
      out.push(`<ol>${items.join('')}</ol>`)
      continue
    }
    out.push(`<p>${renderInlineMd(line)}</p>`)
    i++
  }
  return out.join('')
}
