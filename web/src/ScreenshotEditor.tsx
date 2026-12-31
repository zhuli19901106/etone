import { useCallback, useEffect, useRef, useState } from 'react'
import { IconCollapse, IconExpand } from './components/Icons'

interface Props {
  imageSrc: string
  onCancel: () => void
  onConfirm: (file: File) => void
}

interface Rect {
  x: number
  y: number
  w: number
  h: number
}

interface Point {
  x: number
  y: number
}

type Tool = 'select' | 'pencil' | 'mosaic'

type Annotation =
  | { type: 'pencil'; points: Point[]; color: string; width: number }
  | { type: 'mosaic'; x: number; y: number; w: number; h: number }

type DragState =
  | { kind: 'new'; start: Point }
  | { kind: 'move'; startRect: Rect; startPt: Point }
  | { kind: 'resize'; handle: string; startRect: Rect; startPt: Point }
  | { kind: 'pencil'; points: Point[] }
  | { kind: 'mosaic'; start: Point }

const COLORS = ['#f54a45', '#ffd60a', '#2f7bff', '#111827', '#ffffff']

function clamp(v: number, min: number, max: number) {
  return Math.min(Math.max(v, min), Math.max(min, max))
}

function rectFromPoints(a: Point, b: Point, W: number, H: number): Rect {
  const x1 = clamp(Math.min(a.x, b.x), 0, W)
  const y1 = clamp(Math.min(a.y, b.y), 0, H)
  const x2 = clamp(Math.max(a.x, b.x), 0, W)
  const y2 = clamp(Math.max(a.y, b.y), 0, H)
  return { x: x1, y: y1, w: Math.max(0, x2 - x1), h: Math.max(0, y2 - y1) }
}

function getHandles(r: Rect) {
  return [
    { id: 'nw', x: r.x, y: r.y },
    { id: 'n', x: r.x + r.w / 2, y: r.y },
    { id: 'ne', x: r.x + r.w, y: r.y },
    { id: 'e', x: r.x + r.w, y: r.y + r.h / 2 },
    { id: 'se', x: r.x + r.w, y: r.y + r.h },
    { id: 's', x: r.x + r.w / 2, y: r.y + r.h },
    { id: 'sw', x: r.x, y: r.y + r.h },
    { id: 'w', x: r.x, y: r.y + r.h / 2 },
  ]
}

function pointInRect(p: Point, r: Rect) {
  return p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h
}

function hitHandle(sel: Rect, p: Point): string | null {
  const radius = 10
  for (const h of getHandles(sel)) {
    if (Math.abs(p.x - h.x) <= radius && Math.abs(p.y - h.y) <= radius) return h.id
  }
  return null
}

function drawAnnotations(
  ctx: CanvasRenderingContext2D,
  annotations: Annotation[],
  preview: Annotation | null,
  base: HTMLCanvasElement,
  scale: number,
) {
  const list = preview ? [...annotations, preview] : annotations
  for (const a of list) {
    if (a.type === 'pencil') {
      ctx.save()
      ctx.strokeStyle = a.color
      ctx.fillStyle = a.color
      ctx.lineWidth = a.width
      ctx.lineCap = 'round'
      ctx.lineJoin = 'round'
      if (a.points.length === 1) {
        ctx.beginPath()
        ctx.arc(a.points[0].x, a.points[0].y, a.width / 2, 0, Math.PI * 2)
        ctx.fill()
      } else if (a.points.length > 1) {
        ctx.beginPath()
        ctx.moveTo(a.points[0].x, a.points[0].y)
        for (let i = 1; i < a.points.length; i++) ctx.lineTo(a.points[i].x, a.points[i].y)
        ctx.stroke()
      }
      ctx.restore()
    } else {
      const w = Math.max(1, Math.round(a.w))
      const h = Math.max(1, Math.round(a.h))
      if (w < 2 || h < 2) continue
      const tw = Math.max(1, Math.floor(w / 9))
      const th = Math.max(1, Math.floor(h / 9))
      const tmp = document.createElement('canvas')
      tmp.width = tw
      tmp.height = th
      const tctx = tmp.getContext('2d')
      if (!tctx) continue
      tctx.imageSmoothingEnabled = true
      try {
        tctx.drawImage(base, a.x / scale, a.y / scale, a.w / scale, a.h / scale, 0, 0, tw, th)
      } catch {
        continue
      }
      ctx.save()
      ctx.imageSmoothingEnabled = false
      ctx.drawImage(tmp, 0, 0, tw, th, a.x, a.y, a.w, a.h)
      ctx.restore()
    }
  }
}

function fileStamp() {
  const d = new Date()
  const p = (n: number) => (n < 10 ? `0${n}` : String(n))
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

export function ScreenshotEditor({ imageSrc, onCancel, onConfirm }: Props) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const baseRef = useRef<HTMLCanvasElement | null>(null)
  const scaleRef = useRef(1)
  const [size, setSize] = useState({ w: 0, h: 0 })
  const [ready, setReady] = useState(false)
  const [tool, setTool] = useState<Tool>('select')
  const [color, setColor] = useState(COLORS[0])
  const [selection, setSelection] = useState<Rect | null>(null)
  const [annotations, setAnnotations] = useState<Annotation[]>([])
  const [confirming, setConfirming] = useState(false)

  const sizeRef = useRef(size)
  sizeRef.current = size
  const selectionRef = useRef<Rect | null>(selection)
  selectionRef.current = selection
  const annotationsRef = useRef<Annotation[]>(annotations)
  annotationsRef.current = annotations
  const toolRef = useRef(tool)
  toolRef.current = tool
  const colorRef = useRef(color)
  colorRef.current = color
  const dragRef = useRef<DragState | null>(null)
  const previewRef = useRef<Annotation | null>(null)

  useEffect(() => {
    let cancelled = false
    const img = new Image()
    img.onload = () => {
      if (cancelled) return
      const availW = Math.max(360, window.innerWidth - 80)
      const availH = Math.max(260, window.innerHeight - 170)
      const scale = Math.min(availW / img.naturalWidth, availH / img.naturalHeight, 1)
      const w = Math.max(120, Math.round(img.naturalWidth * scale))
      const h = Math.max(90, Math.round(img.naturalHeight * scale))
      const base = document.createElement('canvas')
      base.width = img.naturalWidth
      base.height = img.naturalHeight
      base.getContext('2d')?.drawImage(img, 0, 0)
      baseRef.current = base
      scaleRef.current = w / img.naturalWidth
      selectionRef.current = null
      annotationsRef.current = []
      previewRef.current = null
      setSelection(null)
      setAnnotations([])
      setSize({ w, h })
      setReady(true)
    }
    img.src = imageSrc
    return () => {
      cancelled = true
    }
  }, [imageSrc])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCancel()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onCancel])

  const renderCanvas = useCallback(() => {
    const canvas = canvasRef.current
    const base = baseRef.current
    const { w, h } = sizeRef.current
    if (!canvas || !base || !w || !h) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.clearRect(0, 0, w, h)
    ctx.imageSmoothingEnabled = true
    ctx.drawImage(base, 0, 0, w, h)
    const sel = selectionRef.current
    if (sel) {
      ctx.save()
      ctx.beginPath()
      ctx.rect(sel.x, sel.y, sel.w, sel.h)
      ctx.clip()
      drawAnnotations(ctx, annotationsRef.current, previewRef.current, base, scaleRef.current)
      ctx.restore()

      // dim outside the selection
      ctx.save()
      ctx.fillStyle = 'rgba(0,0,0,0.45)'
      ctx.beginPath()
      ctx.rect(0, 0, w, h)
      ctx.rect(sel.x, sel.y, sel.w, sel.h)
      ctx.fill('evenodd')
      ctx.restore()

      // selection border & handles
      ctx.save()
      ctx.strokeStyle = '#3370ff'
      ctx.lineWidth = 1.5
      ctx.strokeRect(sel.x + 0.5, sel.y + 0.5, Math.max(0, sel.w - 1), Math.max(0, sel.h - 1))
      for (const handle of getHandles(sel)) {
        ctx.fillStyle = '#ffffff'
        ctx.strokeStyle = '#3370ff'
        ctx.lineWidth = 1.5
        ctx.beginPath()
        ctx.rect(handle.x - 4, handle.y - 4, 8, 8)
        ctx.fill()
        ctx.stroke()
      }
      ctx.restore()
    }
  }, [])

  useEffect(() => {
    if (ready) renderCanvas()
  }, [ready, size, selection, annotations, renderCanvas])

  function commitSelection(rect: Rect | null) {
    selectionRef.current = rect
    setSelection(rect)
    renderCanvas()
  }

  function commitAnnotations(list: Annotation[]) {
    annotationsRef.current = list
    setAnnotations(list)
    renderCanvas()
  }

  function getPoint(e: React.PointerEvent<HTMLCanvasElement>): Point {
    const canvas = canvasRef.current!
    const rect = canvas.getBoundingClientRect()
    const sx = canvas.width / rect.width
    const sy = canvas.height / rect.height
    return { x: clamp((e.clientX - rect.left) * sx, 0, canvas.width), y: clamp((e.clientY - rect.top) * sy, 0, canvas.height) }
  }

  function onPointerDown(e: React.PointerEvent<HTMLCanvasElement>) {
    if (e.button !== 0) return
    const canvas = canvasRef.current
    if (!canvas) return
    e.preventDefault()
    canvas.setPointerCapture(e.pointerId)
    const pt = getPoint(e)
    const sel = selectionRef.current
    const activeTool = toolRef.current
    if (sel) {
      const handle = hitHandle(sel, pt)
      if (handle) {
        dragRef.current = { kind: 'resize', handle, startRect: { ...sel }, startPt: pt }
        return
      }
      if (pointInRect(pt, sel)) {
        if (activeTool === 'pencil') {
          dragRef.current = { kind: 'pencil', points: [pt] }
          previewRef.current = { type: 'pencil', points: [pt], color: colorRef.current, width: 3 }
          renderCanvas()
          return
        }
        if (activeTool === 'mosaic') {
          dragRef.current = { kind: 'mosaic', start: pt }
          previewRef.current = { type: 'mosaic', x: pt.x, y: pt.y, w: 0, h: 0 }
          renderCanvas()
          return
        }
        dragRef.current = { kind: 'move', startRect: { ...sel }, startPt: pt }
        return
      }
      if (activeTool !== 'select') return
    }
    // start a new selection
    previewRef.current = null
    dragRef.current = { kind: 'new', start: pt }
    commitAnnotations([])
    commitSelection({ x: pt.x, y: pt.y, w: 0, h: 0 })
  }

  function onPointerMove(e: React.PointerEvent<HTMLCanvasElement>) {
    const drag = dragRef.current
    const canvas = canvasRef.current
    if (!drag || !canvas) return
    e.preventDefault()
    const pt = getPoint(e)
    const { w: W, h: H } = sizeRef.current
    if (drag.kind === 'new') {
      commitSelection(rectFromPoints(drag.start, pt, W, H))
    } else if (drag.kind === 'move') {
      const dx = pt.x - drag.startPt.x
      const dy = pt.y - drag.startPt.y
      const nx = clamp(drag.startRect.x + dx, 0, W - drag.startRect.w)
      const ny = clamp(drag.startRect.y + dy, 0, H - drag.startRect.h)
      commitSelection({ ...drag.startRect, x: nx, y: ny })
    } else if (drag.kind === 'resize') {
      const { startRect, startPt, handle } = drag
      const dx = pt.x - startPt.x
      const dy = pt.y - startPt.y
      let { x, y, w, h } = startRect
      const right = x + w
      const bottom = y + h
      if (handle.includes('w')) {
        const nx = clamp(x + dx, 0, right - 10)
        w = right - nx
        x = nx
      }
      if (handle.includes('e')) {
        w = clamp(w + dx, 10, W - x)
      }
      if (handle.includes('n')) {
        const ny = clamp(y + dy, 0, bottom - 10)
        h = bottom - ny
        y = ny
      }
      if (handle.includes('s')) {
        h = clamp(h + dy, 10, H - y)
      }
      commitSelection({ x, y, w, h })
    } else if (drag.kind === 'pencil') {
      const last = drag.points[drag.points.length - 1]
      if (!last || Math.hypot(pt.x - last.x, pt.y - last.y) >= 2) {
        drag.points.push(pt)
        previewRef.current = { type: 'pencil', points: [...drag.points], color: colorRef.current, width: 3 }
        renderCanvas()
      }
    } else if (drag.kind === 'mosaic') {
      previewRef.current = { type: 'mosaic', ...rectFromPoints(drag.start, pt, W, H) }
      renderCanvas()
    }
  }

  function onPointerUp(e: React.PointerEvent<HTMLCanvasElement>) {
    const drag = dragRef.current
    const canvas = canvasRef.current
    dragRef.current = null
    if (!drag) return
    if (canvas) {
      try {
        canvas.releasePointerCapture(e.pointerId)
      } catch {
        // ignore
      }
    }
    const preview = previewRef.current
    previewRef.current = null
    if (drag.kind === 'new') {
      const sel = selectionRef.current
      if (!sel || sel.w < 6 || sel.h < 6) commitSelection(null)
      else commitSelection({ ...sel })
    } else if (drag.kind === 'pencil') {
      if (preview && preview.type === 'pencil' && preview.points.length > 0) {
        commitAnnotations([...annotationsRef.current, preview])
      }
    } else if (drag.kind === 'mosaic') {
      if (preview && preview.type === 'mosaic' && preview.w >= 4 && preview.h >= 4) {
        commitAnnotations([...annotationsRef.current, preview])
      }
    }
    renderCanvas()
  }

  function undo() {
    if (annotationsRef.current.length === 0) return
    commitAnnotations(annotationsRef.current.slice(0, -1))
  }

  function reselect() {
    previewRef.current = null
    commitAnnotations([])
    commitSelection(null)
  }

  async function confirm() {
    const sel = selectionRef.current
    const base = baseRef.current
    if (!sel || sel.w < 2 || sel.h < 2 || !base || confirming) return
    setConfirming(true)
    try {
      const scale = scaleRef.current
      const outW = Math.max(1, Math.round(sel.w / scale))
      const outH = Math.max(1, Math.round(sel.h / scale))
      const out = document.createElement('canvas')
      out.width = outW
      out.height = outH
      const ctx = out.getContext('2d')
      if (!ctx) return
      ctx.drawImage(base, sel.x / scale, sel.y / scale, sel.w / scale, sel.h / scale, 0, 0, outW, outH)
      ctx.save()
      const k = 1 / scale
      ctx.translate(-sel.x * k, -sel.y * k)
      ctx.scale(k, k)
      drawAnnotations(ctx, annotationsRef.current, null, base, scale)
      ctx.restore()
      const blob = await new Promise<Blob | null>((resolve) => out.toBlob(resolve, 'image/png'))
      if (!blob) return
      const file = new File([blob], `屏幕截图-${fileStamp()}.png`, { type: 'image/png' })
      onConfirm(file)
    } finally {
      setConfirming(false)
    }
  }

  const cursor = tool === 'pencil' || tool === 'mosaic' ? 'crosshair' : 'default'

  return (
    <div className="shot-editor">
      <div className="shot-topbar">
        <div className="shot-title">截图</div>
        <div className="shot-tools">
          <button
            type="button"
            className={`shot-tool${tool === 'select' ? ' active' : ''}`}
            title="框选 / 移动选区"
            onClick={() => setTool('select')}
          >
            {tool === 'select' ? <IconExpand /> : <IconCollapse />}
            <span>框选</span>
          </button>
          <button
            type="button"
            className={`shot-tool${tool === 'pencil' ? ' active' : ''}`}
            title="铅笔"
            onClick={() => setTool('pencil')}
          >
            ✏️ <span>铅笔</span>
          </button>
          <button
            type="button"
            className={`shot-tool${tool === 'mosaic' ? ' active' : ''}`}
            title="马赛克"
            onClick={() => setTool('mosaic')}
          >
            ▦ <span>马赛克</span>
          </button>
          {tool === 'pencil' && (
            <div className="shot-colors">
              {COLORS.map((c) => (
                <button
                  key={c}
                  type="button"
                  className={`shot-color${color === c ? ' active' : ''}`}
                  style={{ background: c }}
                  title="画笔颜色"
                  onClick={() => setColor(c)}
                />
              ))}
            </div>
          )}
          <span className="shot-divider" />
          <button type="button" className="shot-tool" onClick={undo} disabled={annotations.length === 0}>
            撤销
          </button>
          <button type="button" className="shot-tool" onClick={reselect} disabled={!selection}>
            重新框选
          </button>
        </div>
        <div className="shot-actions">
          <button type="button" className="btn btn-ghost btn-sm" onClick={onCancel}>
            取消
          </button>
          <button type="button" className="btn btn-primary btn-sm" disabled={!selection || confirming} onClick={confirm}>
            {confirming ? '处理中…' : '发送截图'}
          </button>
        </div>
      </div>
      <div className="shot-stage">
        {ready ? (
          <canvas
            ref={canvasRef}
            width={size.w}
            height={size.h}
            style={{ width: size.w, height: size.h, cursor }}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerUp}
          />
        ) : (
          <div className="shot-loading">正在加载截图…</div>
        )}
      </div>
      <div className="shot-hint">
        {selection
          ? '拖动选区边框或角可调整大小，拖动选区内部可移动；选择铅笔 / 马赛克可在选区内绘制；Esc 取消'
          : '按住鼠标左键拖拽框选要截取的区域（Esc 取消）'}
      </div>
    </div>
  )
}
