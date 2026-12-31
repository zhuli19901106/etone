import { useMemo, useState } from 'react'
import { flattenDepartments } from './deptUtil'
import type { Department } from './types'

interface Props {
  title: string
  departments: Department[]
  initialName?: string
  initialParentId: string | null
  excludeId?: string
  confirmLabel?: string
  busy?: boolean
  error?: string
  onSubmit: (name: string, parentId: string | null) => void | Promise<void>
  onClose: () => void
}

export function DepartmentModal({
  title,
  departments,
  initialName = '',
  initialParentId,
  excludeId,
  confirmLabel = '保存',
  busy = false,
  error = '',
  onSubmit,
  onClose,
}: Props) {
  const [name, setName] = useState(initialName)
  const [parentId, setParentId] = useState<string>(initialParentId || '')

  const options = useMemo(() => {
    const blocked = new Set<string>()
    if (excludeId) {
      blocked.add(excludeId)
      const childrenMap = new Map<string | null, Department[]>()
      for (const d of departments) {
        const key = d.parent_id || null
        const arr = childrenMap.get(key) || []
        arr.push(d)
        childrenMap.set(key, arr)
      }
      const walk = (id: string) => {
        for (const c of childrenMap.get(id) || []) {
          blocked.add(c.id)
          walk(c.id)
        }
      }
      walk(excludeId)
    }
    return flattenDepartments(departments).filter((d) => !blocked.has(d.id))
  }, [departments, excludeId])

  function submit() {
    const trimmed = name.trim()
    if (!trimmed || busy) return
    void onSubmit(trimmed, parentId || null)
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-title">{title}</div>
        <label className="modal-field">
          <span>部门名称</span>
          <input
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="例如：研发一组"
            maxLength={64}
            onKeyDown={(e) => {
              if (e.key === 'Enter') submit()
            }}
          />
        </label>
        <label className="modal-field">
          <span>上级部门</span>
          <select value={parentId} onChange={(e) => setParentId(e.target.value)}>
            <option value="">无（顶级部门）</option>
            {options.map((d) => (
              <option key={d.id} value={d.id}>
                {d.path}
              </option>
            ))}
          </select>
        </label>
        {error && <div className="auth-error">{error}</div>}
        <div className="modal-actions">
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            取消
          </button>
          <button type="button" className="btn btn-primary" disabled={!name.trim() || busy} onClick={submit}>
            {busy ? '保存中…' : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  )
}
