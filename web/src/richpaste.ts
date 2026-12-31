/**
 * Convert clipboard HTML (web pages, Word, Google Docs, etc.) into the compact
 * Markdown subset supported by the app's RichText renderer, so pasted content
 * keeps its formatting as closely as possible.
 */

const SKIP_TAGS = new Set(['script', 'style', 'head', 'meta', 'title', 'link', 'noscript', 'o:p', 'xml', 'template'])

const BLOCK_TAGS = new Set([
  'p',
  'div',
  'section',
  'article',
  'main',
  'header',
  'footer',
  'aside',
  'nav',
  'form',
  'fieldset',
  'center',
  'address',
  'figure',
  'figcaption',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'blockquote',
  'pre',
  'ul',
  'ol',
  'li',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'hr',
  'dl',
  'dt',
  'dd',
])

function cleanText(s: string): string {
  return s.replace(/[\u200b-\u200d\ufeff]/g, '').replace(/\u00a0/g, ' ')
}

function cleanInlineText(s: string): string {
  return cleanText(s).replace(/[ \t\r\n]+/g, ' ')
}

function wrapMark(marker: string, inner: string): string {
  if (!inner || !inner.trim()) return inner
  const m = inner.match(/^(\s*)([\s\S]*?)(\s*)$/)
  if (!m) return inner
  const [, lead, core, trail] = m
  if (!core) return inner
  if (core.length >= marker.length * 2 && core.startsWith(marker) && core.endsWith(marker)) return inner
  return `${lead}${marker}${core}${marker}${trail}`
}

function styleFlags(el: Element) {
  const style = (el.getAttribute('style') || '').toLowerCase()
  const weightRaw = /font-weight\s*:\s*([^;]+)/.exec(style)?.[1]?.trim() || ''
  const weightNum = Number(weightRaw)
  const bold = weightRaw.includes('bold') || (Number.isFinite(weightNum) && weightNum >= 600)
  const italic = /font-style\s*:\s*(italic|oblique)/.test(style) || /font-style\s*:\s*italic/.test(style)
  const underline = /text-decoration[^;]*underline/.test(style) || /text-decoration-line[^;]*underline/.test(style)
  const strike = /text-decoration[^;]*line-through/.test(style) || /text-decoration-line[^;]*line-through/.test(style)
  return { bold, italic, underline, strike }
}

function applyStyleFlags(text: string, flags: ReturnType<typeof styleFlags>): string {
  if (!flags.bold && !flags.italic && !flags.underline && !flags.strike) return text
  return text
    .split('\n')
    .map((line) => {
      if (!line.trim()) return line
      const m = line.match(/^(\s*(?:#{1,3}\s+|>\s?|(?:[-*]|\d+\.)\s+)?)([\s\S]*?)(\s*)$/)
      if (!m) return line
      const [, prefix, core, trail] = m
      if (!core) return line
      let out = core
      if (flags.strike) out = wrapMark('~~', out)
      if (flags.underline) out = wrapMark('__', out)
      if (flags.bold && flags.italic) out = wrapMark('***', out)
      else if (flags.bold) out = wrapMark('**', out)
      else if (flags.italic) out = wrapMark('*', out)
      return prefix + out + trail
    })
    .join('\n')
}

function renderInline(el: Element): string {
  const tag = el.tagName.toLowerCase()
  if (SKIP_TAGS.has(tag)) return ''
  if (tag === 'br') return '\n'
  if (tag === 'img') {
    const alt = (el.getAttribute('alt') || '').trim()
    const src = (el.getAttribute('src') || '').trim()
    if (/^https?:\/\//i.test(src)) {
      return alt ? `[${alt.replace(/[\[\]]/g, '')}](${src})` : ''
    }
    return alt
  }
  if (tag === 'code' || tag === 'kbd' || tag === 'samp' || tag === 'tt') {
    const raw = cleanInlineText(el.textContent || '')
    if (raw && !raw.includes('`')) return wrapMark('`', raw)
    return raw
  }
  if (el.classList?.contains('task-box')) return ''
  let inner = ''
  for (const child of Array.from(el.childNodes)) {
    if (child.nodeType === Node.TEXT_NODE) {
      inner += cleanInlineText(child.nodeValue || '')
    } else if (child.nodeType === Node.ELEMENT_NODE) {
      const childEl = child as Element
      if (BLOCK_TAGS.has(childEl.tagName.toLowerCase())) {
        inner += ' ' + renderFlow(childEl).replace(/\n+/g, ' ') + ' '
      } else {
        inner += renderInline(childEl)
      }
    }
  }
  if (!inner.trim()) return inner
  const mentionUser = el.getAttribute('data-mention-user')
  if (mentionUser) return `[@${inner.trim().replace(/^@/, '')}](etone://user/${mentionUser})`
  const mentionDoc = el.getAttribute('data-mention-doc')
  if (mentionDoc) return `[@${inner.trim().replace(/^@/, '')}](etone://doc/${mentionDoc})`
  const flags = styleFlags(el)
  const bold = tag === 'b' || tag === 'strong' || flags.bold
  const italic = tag === 'i' || tag === 'em' || flags.italic
  const underline = tag === 'u' || tag === 'ins' || flags.underline
  const strike = tag === 's' || tag === 'strike' || tag === 'del' || flags.strike

  if (tag === 'a') {
    const href = (el.getAttribute('href') || '').trim()
    if (/^https?:\/\//i.test(href) || href.startsWith('etone://')) {
      const label = inner.trim().replace(/[\[\]]/g, '') || href
      inner = `[${label}](${href.replace(/\s/g, '%20').replace(/\)/g, '%29')})`
    }
  }

  return applyStyleFlags(inner, { bold, italic, underline, strike })
}

function renderTable(table: Element): string {
  const rows: string[][] = []
  let width = 0
  for (const tr of Array.from(table.querySelectorAll('tr'))) {
    const cells = Array.from(tr.children)
      .filter((c) => ['td', 'th'].includes(c.tagName.toLowerCase()))
      .map((c) => renderFlow(c).replace(/\n+/g, ' ').replace(/\|/g, '｜').trim())
    if (cells.length === 0) continue
    rows.push(cells)
    width = Math.max(width, cells.length)
  }
  if (rows.length === 0 || width === 0) return ''
  const pad = (r: string[]) => {
    const out = r.slice()
    while (out.length < width) out.push('')
    return '| ' + out.join(' | ') + ' |'
  }
  const lines = [pad(rows[0]), '| ' + Array(width).fill('---').join(' | ') + ' |']
  for (let i = 1; i < rows.length; i++) lines.push(pad(rows[i]))
  return lines.join('\n')
}

function renderList(el: Element, tag: 'ul' | 'ol'): string {
  const lines: string[] = []
  let num = 1
  for (const child of Array.from(el.children)) {
    const ctag = child.tagName.toLowerCase()
    if (ctag !== 'li') continue
    const box = child.querySelector('.task-box')
    const text = renderFlow(child).trim()
    if (!text) continue
    let prefix = tag === 'ol' ? `${num++}. ` : '- '
    if (box) {
      const checked = box.getAttribute('data-checked') === 'true' || /☑/.test(box.textContent || '')
      prefix = checked ? '- [x] ' : '- [ ] '
    }
    const parts = text.split('\n')
    lines.push(prefix + parts[0])
    for (let i = 1; i < parts.length; i++) {
      lines.push('  ' + parts[i])
    }
  }
  return lines.join('\n')
}

function renderBlock(el: Element, tag: string): string {
  const ownFlags = styleFlags(el)
  if (/^h[1-6]$/.test(tag)) {
    const level = Math.min(3, Number(tag[1]))
    const content = applyStyleFlags(renderFlow(el).replace(/\n+/g, ' ').trim(), ownFlags)
    return content ? '#'.repeat(level) + ' ' + content : ''
  }
  if (tag === 'blockquote') {
    return applyStyleFlags(
      renderFlow(el)
        .split('\n')
        .filter((l) => l.trim() !== '')
        .map((l) => '> ' + l.trim())
        .join('\n'),
      ownFlags,
    )
  }
  if (tag === 'pre') {
    const text = cleanText(el.textContent || '').replace(/\r\n/g, '\n').replace(/\n+$/, '')
    return text ? '```\n' + text + '\n```' : ''
  }
  if (tag === 'ul') return renderList(el, 'ul')
  if (tag === 'ol') return renderList(el, 'ol')
  if (tag === 'table') return renderTable(el)
  if (tag === 'hr') return '---'
  return applyStyleFlags(renderFlow(el), ownFlags)
}

function renderFlow(node: Node): string {
  const blocks: string[] = []
  let inline = ''
  const flush = () => {
    let t = inline
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n[ \t]+/g, '\n')
      .replace(/ {2,}/g, ' ')
      .trim()
    if (t) blocks.push(t)
    inline = ''
  }
  for (const child of Array.from(node.childNodes)) {
    if (child.nodeType === Node.TEXT_NODE) {
      inline += cleanInlineText(child.nodeValue || '')
    } else if (child.nodeType === Node.ELEMENT_NODE) {
      const el = child as Element
      const tag = el.tagName.toLowerCase()
      if (SKIP_TAGS.has(tag)) continue
      if (el.classList?.contains('task-box')) continue
      if (tag === 'br') {
        inline += '\n'
      } else if (BLOCK_TAGS.has(tag)) {
        flush()
        const block = renderBlock(el, tag)
        if (block.trim()) blocks.push(block)
      } else {
        inline += renderInline(el)
      }
    }
  }
  flush()
  return blocks.join('\n')
}

export function htmlToMarkdown(html: string): string {
  if (!html || !html.trim()) return ''
  let doc: Document
  try {
    doc = new DOMParser().parseFromString(html, 'text/html')
  } catch {
    return ''
  }
  const body = doc.body
  if (!body) return ''
  let md = renderFlow(body)
  md = md
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .split('\n')
    .map((line) => {
      // Word/browser bullets: "•\t..." / "· ..." -> "- ..."
      let l = line.replace(/^([ \t]*)[•·▪◦●○]\s+/, '$1- ')
      // "1)..." -> "1. ..."
      l = l.replace(/^([ \t]*)(\d+)[.)]\s+/, '$1$2. ')
      return l
    })
    .join('\n')
    .trim()
  return md
}
