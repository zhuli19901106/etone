import { useEffect, useRef, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { formatSize } from './util'

export interface ContextMenuItem {
  label?: string
  separator?: boolean
  icon?: string
  danger?: boolean
  disabled?: boolean
  onClick?: () => void
  /** Render arbitrary custom content instead of a standard menu row. */
  node?: ReactNode
}

export function ContextMenu({
  x,
  y,
  items,
  onClose,
}: {
  x: number
  y: number
  items: ContextMenuItem[]
  onClose: () => void
}) {
  const menuRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) onClose()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    const onScroll = () => onClose()
    window.addEventListener('mousedown', onDown, true)
    window.addEventListener('keydown', onKey)
    window.addEventListener('resize', onScroll)
    window.addEventListener('scroll', onScroll, true)
    return () => {
      window.removeEventListener('mousedown', onDown, true)
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('resize', onScroll)
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [onClose])

  const estHeight = items.reduce((h, it) => h + (it.separator ? 11 : it.node ? 112 : 38), 16)
  const safeLeft = Math.max(8, Math.min(x, window.innerWidth - 300))
  const safeTop = Math.max(8, Math.min(y, window.innerHeight - estHeight - 8))
  const left = safeLeft
  const top = safeTop

  return createPortal(
    <div
      ref={menuRef}
      className="context-menu"
      style={{ left, top }}
      role="menu"
      onContextMenu={(e) => e.preventDefault()}
    >
      {items.map((it, idx) => {
        if (it.separator) return <div key={`sep-${idx}`} className="context-menu-sep" />
        if (it.node) {
          return (
            <div key={`node-${idx}`} className="context-menu-node">
              {it.node}
            </div>
          )
        }
        return (
          <button
            key={`${it.label || 'item'}-${idx}`}
            type="button"
            role="menuitem"
            className={`context-menu-item${it.danger ? ' danger' : ''}`}
            disabled={it.disabled}
            onClick={() => {
              if (it.disabled) return
              onClose()
              it.onClick?.()
            }}
          >
            {it.icon && <span className="context-menu-icon">{it.icon}</span>}
            <span>{it.label}</span>
          </button>
        )
      })}
    </div>,
    document.body,
  )
}

export interface FileInfoData {
  name: string
  mime: string
  size: number
  senderName?: string
  createdAt?: string
}

function fileKindLabel(mime: string, name: string): string {
  const m = (mime || '').toLowerCase()
  if (m.startsWith('image/')) return '图片'
  if (m.startsWith('video/')) return '视频'
  if (m.startsWith('audio/')) return '音频'
  if (m.startsWith('text/')) return '文本文件'
  if (m.includes('pdf')) return 'PDF 文档'
  if (m.includes('zip') || m.includes('rar') || m.includes('7z')) return '压缩包'
  if (m.includes('word') || m.includes('document')) return 'Word 文档'
  if (m.includes('sheet') || m.includes('excel')) return '表格'
  if (name.includes('.')) return name.split('.').pop()!.toUpperCase() + ' 文件'
  return '文件'
}

export function FileInfoModal({
  info,
  onClose,
  onDownload,
}: {
  info: FileInfoData
  onClose: () => void
  onDownload?: () => void
}) {
  return createPortal(
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal file-info-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-title">文件信息</div>
        <div className="file-info-body">
          <div className="file-info-row">
            <span className="file-info-label">文件名</span>
            <span className="file-info-value">{info.name || '未命名文件'}</span>
          </div>
          <div className="file-info-row">
            <span className="file-info-label">类型</span>
            <span className="file-info-value">
              {fileKindLabel(info.mime, info.name || '')}
              {info.mime ? `（${info.mime}）` : ''}
            </span>
          </div>
          <div className="file-info-row">
            <span className="file-info-label">大小</span>
            <span className="file-info-value">{formatSize(info.size || 0)}</span>
          </div>
          {info.senderName && (
            <div className="file-info-row">
              <span className="file-info-label">发送人</span>
              <span className="file-info-value">{info.senderName}</span>
            </div>
          )}
          {info.createdAt && (
            <div className="file-info-row">
              <span className="file-info-label">发送时间</span>
              <span className="file-info-value">
                {new Date(info.createdAt).toLocaleString('zh-CN', { hour12: false })}
              </span>
            </div>
          )}
        </div>
        <div className="modal-actions">
          {onDownload && (
            <button type="button" className="btn btn-primary btn-sm" onClick={onDownload}>
              下载文件
            </button>
          )}
          <button type="button" className="btn btn-ghost btn-sm" onClick={onClose}>
            关闭
          </button>
        </div>
      </div>
    </div>,
    document.body,
  )
}
