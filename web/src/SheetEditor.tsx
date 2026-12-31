import { useEffect, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent } from 'react'

interface CellStyle {
  b?: boolean
  i?: boolean
  u?: boolean
  align?: 'left' | 'center' | 'right'
}
interface CellData {
  v: string
  s?: CellStyle
}
interface SheetData {
  rows: number
  cols: number
  cells: Record<string, CellData>
}

const DEFAULT_ROWS = 50
const DEFAULT_COLS = 14
const COL_WIDTH = 110
const ROW_HEIGHT = 28

function colName(c: number): string {
  let n = c
  let s = ''
  while (n >= 0) {
    s = String.fromCharCode(65 + (n % 26)) + s
    n = Math.floor(n / 26) - 1
  }
  return s
}

function cellKey(r: number, c: number): string {
  return `${colName(c)}${r + 1}`
}

function parseRef(ref: string): { r: number; c: number } | null {
  const m = /^([A-Z]+)(\d+)$/.exec(ref.toUpperCase())
  if (!m) return null
  let c = 0
  for (const ch of m[1]) c = c * 26 + (ch.charCodeAt(0) - 64)
  c -= 1
  const r = Number(m[2]) - 1
  if (r < 0 || c < 0) return null
  return { r, c }
}

function parseSheet(content: string): SheetData {
  try {
    const obj = JSON.parse(content || '')
    if (obj && typeof obj === 'object' && obj.cells && typeof obj.cells === 'object') {
      const rows = Math.max(10, Math.min(500, Number(obj.rows) || DEFAULT_ROWS))
      const cols = Math.max(4, Math.min(60, Number(obj.cols) || DEFAULT_COLS))
      return { rows, cols, cells: obj.cells as Record<string, CellData> }
    }
  } catch {
    // empty or invalid => new workbook
  }
  return { rows: DEFAULT_ROWS, cols: DEFAULT_COLS, cells: {} }
}

function serializeSheet(data: SheetData): string {
  return JSON.stringify({ v: 1, rows: data.rows, cols: data.cols, cells: data.cells })
}

export function SheetEditor({
  content,
  readOnly,
  onChange,
}: {
  content: string
  readOnly?: boolean
  onChange: (json: string) => void
}) {
  const initial = useMemo(() => parseSheet(content), []) // eslint-disable-line react-hooks/exhaustive-deps
  const [data, setData] = useState<SheetData>(initial)
  const dataRef = useRef(data)
  dataRef.current = data
  const [selected, setSelected] = useState({ r: 0, c: 0 })
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set([cellKey(0, 0)]))
  const [editing, setEditing] = useState<{ r: number; c: number; value: string } | null>(null)
  const gridRef = useRef<HTMLDivElement | null>(null)
  const editInputRef = useRef<HTMLTextAreaElement | null>(null)
  const anchorRef = useRef({ r: 0, c: 0 })
  const draggingRef = useRef(false)
  const selectedRef = useRef(selected)
  selectedRef.current = selected
  const selectedKeysRef = useRef(selectedKeys)
  selectedKeysRef.current = selectedKeys

  useEffect(() => {
    const onUp = () => {
      draggingRef.current = false
    }
    window.addEventListener('mouseup', onUp)
    return () => window.removeEventListener('mouseup', onUp)
  }, [])

  function rectKeys(r1: number, c1: number, r2: number, c2: number): string[] {
    const out: string[] = []
    const rMin = Math.min(r1, r2)
    const rMax = Math.max(r1, r2)
    const cMin = Math.min(c1, c2)
    const cMax = Math.max(c1, c2)
    for (let r = rMin; r <= rMax; r++) {
      for (let c = cMin; c <= cMax; c++) out.push(cellKey(r, c))
    }
    return out
  }

  function selectSingle(r: number, c: number) {
    anchorRef.current = { r, c }
    setSelected({ r, c })
    setSelectedKeys(new Set([cellKey(r, c)]))
  }

  function selectRangeTo(r: number, c: number) {
    const a = anchorRef.current
    setSelected({ r, c })
    setSelectedKeys(new Set(rectKeys(a.r, a.c, r, c)))
  }

  function toggleCellSelection(r: number, c: number) {
    anchorRef.current = { r, c }
    setSelected({ r, c })
    setSelectedKeys((prev) => {
      const next = new Set(prev)
      const k = cellKey(r, c)
      if (next.has(k)) next.delete(k)
      else next.add(k)
      if (next.size === 0) next.add(k)
      return next
    })
  }

  useEffect(() => {
    if (editing) {
      window.setTimeout(() => {
        editInputRef.current?.focus()
        editInputRef.current?.select()
      }, 0)
    }
  }, [editing?.r, editing?.c])

  function commit(next: SheetData) {
    dataRef.current = next
    setData(next)
    if (!readOnly) onChange(serializeSheet(next))
  }

  function rawValue(r: number, c: number): string {
    return dataRef.current.cells[cellKey(r, c)]?.v || ''
  }

  function cellNum(r: number, c: number, visited: Set<string>): number {
    const ref = cellKey(r, c)
    if (visited.has(ref)) return 0
    const raw = rawValue(r, c).trim()
    if (!raw) return 0
    if (raw.startsWith('=')) {
      const nextVisited = new Set(visited)
      nextVisited.add(ref)
      const v = evalFormula(raw, nextVisited)
      const n = Number(v)
      return Number.isFinite(n) ? n : 0
    }
    const n = Number(raw.replace(/,/g, ''))
    return Number.isFinite(n) ? n : 0
  }

  function evalFormula(formula: string, visited = new Set<string>()): string {
    let expr = formula.slice(1).trim()
    if (!expr) return ''
    // range functions: SUM(A1:B3), AVERAGE, MIN, MAX, COUNT
    expr = expr.replace(
      /\b(SUM|AVERAGE|AVG|MIN|MAX|COUNT)\s*\(\s*([A-Z]+\d+)\s*:\s*([A-Z]+\d+)\s*\)/gi,
      (_m, fnRaw: string, startRef: string, endRef: string) => {
        const fn = fnRaw.toUpperCase()
        const a = parseRef(startRef)
        const b = parseRef(endRef)
        if (!a || !b) return '0'
        const r1 = Math.min(a.r, b.r)
        const r2 = Math.max(a.r, b.r)
        const c1 = Math.min(a.c, b.c)
        const c2 = Math.max(a.c, b.c)
        const nums: number[] = []
        let count = 0
        for (let r = r1; r <= r2; r++) {
          for (let c = c1; c <= c2; c++) {
            const raw = rawValue(r, c).trim()
            if (raw) count++
            nums.push(cellNum(r, c, visited))
          }
        }
        if (fn === 'COUNT') return String(count)
        if (nums.length === 0) return '0'
        if (fn === 'SUM') return String(nums.reduce((x, y) => x + y, 0))
        if (fn === 'AVERAGE' || fn === 'AVG') {
          const nonZero = nums.filter((n) => n !== 0)
          const arr = nonZero.length ? nonZero : nums
          return String(arr.reduce((x, y) => x + y, 0) / arr.length)
        }
        if (fn === 'MIN') return String(Math.min(...nums))
        if (fn === 'MAX') return String(Math.max(...nums))
        return '0'
      },
    )
    // replace remaining cell refs with numeric values
    expr = expr.replace(/\b([A-Z]{1,3})(\d{1,5})\b/g, (_m, col: string, row: string) => {
      const p = parseRef(col + row)
      if (!p) return '0'
      return String(cellNum(p.r, p.c, visited))
    })
    if (!/^[0-9+\-*/().\s]+$/.test(expr)) return '#VALUE!'
    try {
      // eslint-disable-next-line no-new-func
      const result = Function('"use strict"; return (' + expr + ')')()
      if (typeof result !== 'number' || !Number.isFinite(result)) return '#ERROR!'
      const rounded = Math.round(result * 1e10) / 1e10
      return String(rounded)
    } catch {
      return '#ERROR!'
    }
  }

  function displayValue(r: number, c: number): string {
    const raw = rawValue(r, c)
    if (!raw) return ''
    if (raw.startsWith('=')) return evalFormula(raw)
    return raw
  }

  function updateCell(r: number, c: number, value: string, stylePatch?: Partial<CellStyle> | null) {
    const next: SheetData = { ...dataRef.current, cells: { ...dataRef.current.cells } }
    const key = cellKey(r, c)
    const prev = next.cells[key] || { v: '' }
    let style: CellStyle | undefined = stylePatch === undefined ? prev.s : { ...(prev.s || {}), ...(stylePatch || {}) }
    if (style) {
      const cleaned: CellStyle = {}
      if (style.b) cleaned.b = true
      if (style.i) cleaned.i = true
      if (style.u) cleaned.u = true
      if (style.align && style.align !== 'left') cleaned.align = style.align
      style = Object.keys(cleaned).length > 0 ? cleaned : undefined
    }
    if (!value && !style) {
      delete next.cells[key]
    } else {
      next.cells[key] = { v: value, ...(style ? { s: style } : {}) }
    }
    commit(next)
  }

  function moveSelection(dr: number, dc: number, extend = false) {
    const cur = selectedRef.current
    const r = Math.max(0, Math.min(dataRef.current.rows - 1, cur.r + dr))
    const c = Math.max(0, Math.min(dataRef.current.cols - 1, cur.c + dc))
    if (extend) {
      setSelected({ r, c })
      const a = anchorRef.current
      setSelectedKeys(new Set(rectKeys(a.r, a.c, r, c)))
    } else {
      selectSingle(r, c)
    }
  }

  function updateSelectedStyle(patch: Partial<CellStyle>) {
    if (readOnly) return
    const keys = selectedKeysRef.current.size > 0 ? selectedKeysRef.current : new Set([cellKey(selectedRef.current.r, selectedRef.current.c)])
    const next: SheetData = { ...dataRef.current, cells: { ...dataRef.current.cells } }
    for (const key of keys) {
      const prev = next.cells[key] || { v: '' }
      let style: CellStyle = { ...(prev.s || {}), ...patch }
      const cleaned: CellStyle = {}
      if (style.b) cleaned.b = true
      if (style.i) cleaned.i = true
      if (style.u) cleaned.u = true
      if (style.align && style.align !== 'left') cleaned.align = style.align
      style = cleaned
      if (!prev.v && Object.keys(style).length === 0) delete next.cells[key]
      else next.cells[key] = { v: prev.v, ...(Object.keys(style).length ? { s: style } : {}) }
    }
    commit(next)
  }

  function clearSelectedCells() {
    if (readOnly) return
    const keys = selectedKeysRef.current
    if (keys.size === 0) return
    const next: SheetData = { ...dataRef.current, cells: { ...dataRef.current.cells } }
    for (const key of keys) delete next.cells[key]
    commit(next)
  }

  function commitEditing(move?: { dr: number; dc: number }) {
    if (!editing) return
    if (!readOnly) updateCell(editing.r, editing.c, editing.value)
    const { r, c } = editing
    setEditing(null)
    if (move) {
      const nr = Math.max(0, Math.min(dataRef.current.rows - 1, r + move.dr))
      const nc = Math.max(0, Math.min(dataRef.current.cols - 1, c + move.dc))
      selectSingle(nr, nc)
    }
    window.setTimeout(() => gridRef.current?.focus(), 0)
  }

  function startEditing(initialChar?: string) {
    if (readOnly) return
    const raw = rawValue(selected.r, selected.c)
    setEditing({ r: selected.r, c: selected.c, value: initialChar !== undefined ? initialChar : raw })
  }

  function onCellKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      commitEditing({ dr: 1, dc: 0 })
    } else if (e.key === 'Tab') {
      e.preventDefault()
      commitEditing({ dr: 0, dc: e.shiftKey ? -1 : 1 })
    } else if (e.key === 'Escape') {
      e.preventDefault()
      setEditing(null)
      window.setTimeout(() => gridRef.current?.focus(), 0)
    }
    // Shift+Enter falls through and inserts a newline inside the cell.
  }

  function onGridKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (editing) return
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown' || e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault()
      const dr = e.key === 'ArrowUp' ? -1 : e.key === 'ArrowDown' ? 1 : 0
      const dc = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0
      moveSelection(dr, dc, e.shiftKey)
    } else if (e.key === 'Tab') {
      e.preventDefault()
      moveSelection(0, e.shiftKey ? -1 : 1)
    } else if (e.key === 'Enter' || e.key === 'F2') {
      e.preventDefault()
      startEditing()
    } else if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault()
      clearSelectedCells()
    } else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault()
      startEditing(e.key)
    }
  }

  function onGridPaste(e: ClipboardEvent<HTMLDivElement>) {
    if (readOnly || editing) return
    const text = e.clipboardData?.getData('text/plain') || ''
    if (!text) return
    e.preventDefault()
    const lines = text.replace(/\r\n/g, '\n').split('\n')
    if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
    const matrix = lines.map((l) => l.split('\t'))
    const maxCols = Math.max(...matrix.map((r) => r.length))
    const next: SheetData = { ...dataRef.current, cells: { ...dataRef.current.cells } }
    next.rows = Math.max(next.rows, selected.r + matrix.length)
    next.cols = Math.max(next.cols, selected.c + maxCols)
    matrix.forEach((row, ri) => {
      row.forEach((val, ci) => {
        const key = cellKey(selected.r + ri, selected.c + ci)
        if (val === '') delete next.cells[key]
        else next.cells[key] = { v: val }
      })
    })
    commit(next)
  }

  function onGridCopy(e: ClipboardEvent<HTMLDivElement>) {
    if (editing) return
    const coords: { r: number; c: number }[] = []
    for (const key of selectedKeysRef.current) {
      const p = parseRef(key)
      if (p) coords.push(p)
    }
    if (coords.length === 0) coords.push(selectedRef.current)
    const rMin = Math.min(...coords.map((p) => p.r))
    const rMax = Math.max(...coords.map((p) => p.r))
    const cMin = Math.min(...coords.map((p) => p.c))
    const cMax = Math.max(...coords.map((p) => p.c))
    const lines: string[] = []
    for (let r = rMin; r <= rMax; r++) {
      const row: string[] = []
      for (let c = cMin; c <= cMax; c++) row.push(selectedKeysRef.current.has(cellKey(r, c)) ? displayValue(r, c) : '')
      lines.push(row.join('\t'))
    }
    const text = lines.join('\n')
    if (!text) return
    e.preventDefault()
    navigator.clipboard?.writeText(text).catch(() => {})
  }

  function onColHeadMouseDown(e: React.MouseEvent, c: number) {
    if (e.button !== 0) return
    e.preventDefault()
    const rows = dataRef.current.rows
    if (e.shiftKey) {
      const a = anchorRef.current
      const c1 = Math.min(a.c, c)
      const c2 = Math.max(a.c, c)
      setSelected({ r: 0, c })
      setSelectedKeys(new Set(rectKeys(0, c1, rows - 1, c2)))
    } else {
      anchorRef.current = { r: 0, c }
      setSelected({ r: 0, c })
      setSelectedKeys(new Set(rectKeys(0, c, rows - 1, c)))
    }
    gridRef.current?.focus()
  }

  function onRowHeadMouseDown(e: React.MouseEvent, r: number) {
    if (e.button !== 0) return
    e.preventDefault()
    const cols = dataRef.current.cols
    if (e.shiftKey) {
      const a = anchorRef.current
      const r1 = Math.min(a.r, r)
      const r2 = Math.max(a.r, r)
      setSelected({ r, c: 0 })
      setSelectedKeys(new Set(rectKeys(r1, 0, r2, cols - 1)))
    } else {
      anchorRef.current = { r, c: 0 }
      setSelected({ r, c: 0 })
      setSelectedKeys(new Set(rectKeys(r, 0, r, cols - 1)))
    }
    gridRef.current?.focus()
  }

  function addRow() {
    commit({ ...dataRef.current, rows: Math.min(500, dataRef.current.rows + 10) })
  }
  function addCol() {
    commit({ ...dataRef.current, cols: Math.min(60, dataRef.current.cols + 5) })
  }
  function deleteRow() {
    const d = dataRef.current
    if (d.rows <= 2) return
    const cells: Record<string, CellData> = {}
    for (const [key, cell] of Object.entries(d.cells)) {
      const p = parseRef(key)
      if (!p || p.r === selected.r) continue
      const nr = p.r > selected.r ? p.r - 1 : p.r
      cells[cellKey(nr, p.c)] = cell
    }
    commit({ ...d, rows: d.rows - 1, cells })
    setSelected((prev) => ({ ...prev, r: Math.max(0, prev.r - 1) }))
  }
  function deleteCol() {
    const d = dataRef.current
    if (d.cols <= 2) return
    const cells: Record<string, CellData> = {}
    for (const [key, cell] of Object.entries(d.cells)) {
      const p = parseRef(key)
      if (!p || p.c === selected.c) continue
      const nc = p.c > selected.c ? p.c - 1 : p.c
      cells[cellKey(p.r, nc)] = cell
    }
    commit({ ...d, cols: d.cols - 1, cells })
    setSelected((prev) => ({ ...prev, c: Math.max(0, prev.c - 1) }))
  }

  const selKey = cellKey(selected.r, selected.c)
  const selRaw = rawValue(selected.r, selected.c)
  const selStyle = data.cells[selKey]?.s || {}

  return (
    <div className="sheet-editor">
      <div className="sheet-toolbar">
        <button
          type="button"
          className={selStyle.b ? 'active' : ''}
          disabled={readOnly}
          title="加粗"
          onClick={() => updateSelectedStyle({ b: !selStyle.b })}
        >
          <b>B</b>
        </button>
        <button
          type="button"
          className={selStyle.i ? 'active' : ''}
          disabled={readOnly}
          title="斜体"
          onClick={() => updateSelectedStyle({ i: !selStyle.i })}
        >
          <i>I</i>
        </button>
        <button
          type="button"
          className={selStyle.u ? 'active' : ''}
          disabled={readOnly}
          title="下划线"
          onClick={() => updateSelectedStyle({ u: !selStyle.u })}
        >
          <u>U</u>
        </button>
        <span className="sheet-sep" />
        <span className="sheet-tip">Ctrl 多选 · Shift 连选 · Shift+Enter 单元格内换行</span>
        <span className="sheet-sep" />
        <button type="button" disabled={readOnly} onClick={addRow}>
          ＋行
        </button>
        <button type="button" disabled={readOnly} onClick={addCol}>
          ＋列
        </button>
        <button type="button" disabled={readOnly} onClick={deleteRow}>
          删行
        </button>
        <button type="button" disabled={readOnly} onClick={deleteCol}>
          删列
        </button>
        <span className="sheet-tip">支持 =SUM(A1:A5) / AVERAGE / MIN / MAX / COUNT 与从 Excel 粘贴</span>
      </div>
      <div className="sheet-formula-bar">
        <span className="sheet-ref-box">{selKey}</span>
        <span className="sheet-fx">fx</span>
        <input
          value={selRaw}
          readOnly={readOnly}
          placeholder="输入内容或公式，例如 =SUM(A1:A5)"
          onChange={(e) => {
            if (!readOnly) updateCell(selected.r, selected.c, e.target.value)
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              moveSelection(1, 0)
              gridRef.current?.focus()
            } else if (e.key === 'Escape') {
              gridRef.current?.focus()
            }
          }}
        />
      </div>
      <div
        ref={gridRef}
        className="sheet-grid-wrap"
        tabIndex={0}
        onKeyDown={onGridKeyDown}
        onPaste={onGridPaste}
        onCopy={onGridCopy}
      >
        <div
          className="sheet-grid"
          style={{ gridTemplateColumns: `46px repeat(${data.cols}, ${COL_WIDTH}px)` }}
        >
          <div className="sheet-corner" />
          {Array.from({ length: data.cols }).map((_, c) => (
            <div
              key={`col-${c}`}
              className={`sheet-col-head${selected.c === c || [...selectedKeys].some((k) => parseRef(k)?.c === c) ? ' active' : ''}`}
              onMouseDown={(e) => onColHeadMouseDown(e, c)}
            >
              {colName(c)}
            </div>
          ))}
          {Array.from({ length: data.rows }).map((_, r) => (
            <div key={`row-${r}`} className="sheet-row-contents" style={{ display: 'contents' }}>
              <div
                className={`sheet-row-head${selected.r === r || [...selectedKeys].some((k) => parseRef(k)?.r === r) ? ' active' : ''}`}
                onMouseDown={(e) => onRowHeadMouseDown(e, r)}
              >
                {r + 1}
              </div>
              {Array.from({ length: data.cols }).map((_, c) => {
                const key = cellKey(r, c)
                const cell = data.cells[key]
                const isActive = selected.r === r && selected.c === c
                const inSelection = selectedKeys.has(key)
                const isEditing = editing && editing.r === r && editing.c === c
                const style = cell?.s
                const className = `sheet-cell${isActive ? ' selected' : ''}${inSelection && !isActive ? ' selected-range' : ''}${style?.b ? ' b' : ''}${style?.i ? ' i' : ''}${style?.u ? ' u' : ''}`
                return (
                  <div
                    key={key}
                    className={className}
                    onMouseDown={(e) => {
                      if (e.button !== 0) return
                      if (editing) commitEditing()
                      if (e.shiftKey) {
                        e.preventDefault()
                        selectRangeTo(r, c)
                      } else if (e.ctrlKey || e.metaKey) {
                        e.preventDefault()
                        toggleCellSelection(r, c)
                      } else {
                        selectSingle(r, c)
                        draggingRef.current = true
                      }
                      gridRef.current?.focus()
                    }}
                    onMouseEnter={() => {
                      if (draggingRef.current && !editing) selectRangeTo(r, c)
                    }}
                    onDoubleClick={() => {
                      selectSingle(r, c)
                      if (!readOnly) setEditing({ r, c, value: rawValue(r, c) })
                    }}
                  >
                    {isEditing ? (
                      <textarea
                        ref={editInputRef}
                        className="sheet-cell-input"
                        rows={1}
                        value={editing!.value}
                        onChange={(e) => setEditing({ r, c, value: e.target.value })}
                        onKeyDown={onCellKeyDown}
                        onBlur={() => commitEditing()}
                      />
                    ) : (
                      displayValue(r, c)
                    )}
                  </div>
                )
              })}
            </div>
          ))}
        </div>
      </div>
      <div className="sheet-status">
        <span className="sheet-tab">Sheet1</span>
        <span>
          {data.rows} 行 × {data.cols} 列
        </span>
      </div>
    </div>
  )
}
