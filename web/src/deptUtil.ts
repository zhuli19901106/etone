import type { Department } from './types'

export interface DeptOption {
  id: string
  label: string
  path: string
  depth: number
}

/** Flatten the department tree into depth-first order while preserving the hierarchy labels. */
export function flattenDepartments(departments: Department[]): DeptOption[] {
  const ids = new Set(departments.map((d) => d.id))
  const byParent = new Map<string | null, Department[]>()
  for (const d of departments) {
    const key = d.parent_id && ids.has(d.parent_id) ? d.parent_id : null
    const arr = byParent.get(key) || []
    arr.push(d)
    byParent.set(key, arr)
  }
  const out: DeptOption[] = []
  const seen = new Set<string>()
  const walk = (parent: string | null, prefix: string, depth: number) => {
    for (const d of byParent.get(parent) || []) {
      if (seen.has(d.id)) continue
      seen.add(d.id)
      const path = prefix ? `${prefix} / ${d.name}` : d.name
      out.push({ id: d.id, label: `${'\u3000'.repeat(depth)}${depth > 0 ? '└ ' : ''}${d.name}`, path, depth })
      walk(d.id, path, depth + 1)
    }
  }
  walk(null, '', 0)
  for (const d of departments) {
    if (seen.has(d.id)) continue
    seen.add(d.id)
    out.push({ id: d.id, label: d.name, path: d.name, depth: 0 })
  }
  return out
}

export function departmentPathMap(options: DeptOption[]): Map<string, string> {
  const map = new Map<string, string>()
  for (const o of options) map.set(o.id, o.path)
  return map
}
