import { useEffect, useMemo, useState } from 'react'
import { api } from './api'
import { friendlyError } from './errors'
import { departmentPathMap, flattenDepartments } from './deptUtil'
import type { Department, DocNodeDetail, DocOrgPermission, DocPermission, OrgMember } from './types'
import { Avatar } from './components/Avatar'

const ROLE_LABELS: Record<string, string> = {
  owner: '所有者',
  admin: '管理员',
  editor: '可编辑',
  viewer: '可查看',
}

interface Props {
  target: DocNodeDetail
  kind: 'doc' | 'folder'
  departments: Department[]
  orgMembers: OrgMember[]
  notify: (msg: string) => void
  onClose: () => void
  onPermissionsChange?: (patch: { permissions?: DocPermission[]; org_permissions?: DocOrgPermission[] }) => void
}

export function DocPermissionPanel({
  target,
  kind,
  departments,
  orgMembers,
  notify,
  onClose,
  onPermissionsChange,
}: Props) {
  const [perms, setPerms] = useState<DocPermission[]>(target.permissions || [])
  const [orgPerms, setOrgPerms] = useState<DocOrgPermission[]>(target.org_permissions || [])
  const [canManage, setCanManage] = useState(!!target.can_manage)
  const [loading, setLoading] = useState(true)
  const [permBusy, setPermBusy] = useState(false)
  const [permUser, setPermUser] = useState('')
  const [permRole, setPermRole] = useState('viewer')
  const [permDept, setPermDept] = useState('')
  const [orgRole, setOrgRole] = useState('viewer')

  const deptOptions = useMemo(() => flattenDepartments(departments), [departments])
  const deptPath = useMemo(() => departmentPathMap(deptOptions), [deptOptions])

  useEffect(() => {
    let alive = true
    setLoading(true)
    api
      .getDocNodePermissions(target.id)
      .then((res) => {
        if (!alive) return
        setPerms(res.permissions || [])
        setOrgPerms(res.org_permissions || [])
        setCanManage(!!res.can_manage)
        onPermissionsChange?.({ permissions: res.permissions || [], org_permissions: res.org_permissions || [] })
      })
      .catch(() => {
        if (!alive) return
        setPerms(target.permissions || [])
        setOrgPerms(target.org_permissions || [])
        setCanManage(!!target.can_manage)
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target.id])

  const permCandidates = orgMembers.filter((m) => !perms.some((p) => p.user_id === m.id))
  const deptCandidates = deptOptions.filter((d) => !orgPerms.some((p) => p.department_id === d.id))

  function applyPermissions(nextPerms: DocPermission[], nextOrgPerms: DocOrgPermission[]) {
    setPerms(nextPerms)
    setOrgPerms(nextOrgPerms)
    onPermissionsChange?.({ permissions: nextPerms, org_permissions: nextOrgPerms })
  }

  async function refreshPermissions() {
    try {
      const res = await api.getDocNodePermissions(target.id)
      setPerms(res.permissions || [])
      setOrgPerms(res.org_permissions || [])
      setCanManage(!!res.can_manage)
      onPermissionsChange?.({ permissions: res.permissions || [], org_permissions: res.org_permissions || [] })
    } catch {
      // keep the current list if refreshing fails
    }
  }

  async function addPermission() {
    if (!permUser || permBusy) return
    setPermBusy(true)
    try {
      const res = await api.setDocNodePermission(target.id, permUser, permRole)
      applyPermissions(res.permissions || perms, orgPerms)
      setPermUser('')
      notify('个人权限已更新')
    } catch (err) {
      notify(friendlyError(err, '设置个人权限失败'))
    } finally {
      setPermBusy(false)
    }
  }

  async function updatePermission(userId: string, role: string) {
    if (permBusy) return
    setPermBusy(true)
    try {
      const res = await api.setDocNodePermission(target.id, userId, role)
      applyPermissions(res.permissions || perms, orgPerms)
      notify('个人权限已更新')
    } catch (err) {
      notify(friendlyError(err, '更新个人权限失败'))
      await refreshPermissions()
    } finally {
      setPermBusy(false)
    }
  }

  async function removePermission(userId: string) {
    if (permBusy) return
    setPermBusy(true)
    try {
      await api.deleteDocNodePermission(target.id, userId)
      await refreshPermissions()
      notify('已移除个人权限')
    } catch (err) {
      notify(friendlyError(err, '移除个人权限失败'))
    } finally {
      setPermBusy(false)
    }
  }

  async function addOrgPermission() {
    if (!permDept || permBusy) return
    setPermBusy(true)
    try {
      const res = await api.setDocNodeOrgPermission(target.id, permDept, orgRole)
      applyPermissions(perms, res.org_permissions || orgPerms)
      setPermDept('')
      notify('组织权限已更新')
    } catch (err) {
      notify(friendlyError(err, '设置组织权限失败'))
    } finally {
      setPermBusy(false)
    }
  }

  async function updateOrgPermission(departmentId: string, role: string) {
    if (permBusy) return
    setPermBusy(true)
    try {
      const res = await api.setDocNodeOrgPermission(target.id, departmentId, role)
      applyPermissions(perms, res.org_permissions || orgPerms)
      notify('组织权限已更新')
    } catch (err) {
      notify(friendlyError(err, '更新组织权限失败'))
      await refreshPermissions()
    } finally {
      setPermBusy(false)
    }
  }

  async function removeOrgPermission(departmentId: string) {
    if (permBusy) return
    setPermBusy(true)
    try {
      await api.deleteDocNodeOrgPermission(target.id, departmentId)
      await refreshPermissions()
      notify('已移除组织权限')
    } catch (err) {
      notify(friendlyError(err, '移除组织权限失败'))
    } finally {
      setPermBusy(false)
    }
  }

  return (
    <>
      <div className="docs-right-head">
        <div className="docs-right-title">{kind === 'folder' ? '文件夹权限' : '文档权限'}</div>
        <button type="button" className="icon-btn" title="收起" onClick={onClose}>
          ×
        </button>
      </div>
      <div className="docs-role-box">
        <div className="docs-role-line">
          <span>我的权限</span>
          <span className="tag tag-admin">{ROLE_LABELS[target.role || ''] || target.role || '只读'}</span>
        </div>
        <div className="settings-hint">
          {kind === 'folder'
            ? '文件夹权限会继承到其中的文档和子文件夹；组织权限与个人权限取并集，更高权限生效。'
            : '空间、上级文件夹、组织权限组与个人权限会合并计算，取更高权限；这里可以单独添加组织节点或个人。'}
        </div>
      </div>
      {loading ? (
        <div className="empty-small">正在加载权限…</div>
      ) : canManage ? (
        <>
          <div className="docs-perm-section-title">组织权限组</div>
          <div className="docs-perm-hint">按组织架构的部门节点授权，该部门及下级部门的成员自动获得权限。</div>
          <div className="docs-perm-list">
            {orgPerms.map((p) => (
              <div key={p.department_id} className="docs-perm-row docs-perm-org-row">
                <span className="docs-perm-org-icon">🏢</span>
                <div className="docs-perm-info">
                  <span className="docs-perm-name">{deptPath.get(p.department_id) || p.name}</span>
                  <span className="docs-perm-sub">组织节点</span>
                </div>
                <select
                  value={p.role}
                  disabled={permBusy}
                  onChange={(e) => void updateOrgPermission(p.department_id, e.target.value)}
                >
                  <option value="viewer">可查看</option>
                  <option value="editor">可编辑</option>
                </select>
                <button
                  className="icon-btn danger-text"
                  title="移除组织权限"
                  disabled={permBusy}
                  onClick={() => void removeOrgPermission(p.department_id)}
                >
                  ×
                </button>
              </div>
            ))}
            {orgPerms.length === 0 && <div className="empty-small">暂无组织权限组</div>}
          </div>
          <div className="docs-perm-add docs-perm-add-col">
            {deptCandidates.length > 0 ? (
              <select value={permDept} onChange={(e) => setPermDept(e.target.value)}>
                <option value="">选择组织节点…</option>
                {deptCandidates.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.label}
                  </option>
                ))}
              </select>
            ) : (
              <div className="docs-perm-hint">
                {departments.length === 0 ? '组织还没有部门架构，请先在通讯录中创建部门。' : '所有部门都已添加权限。'}
              </div>
            )}
            {deptCandidates.length > 0 && (
              <div className="docs-perm-add-row">
                <select value={orgRole} onChange={(e) => setOrgRole(e.target.value)}>
                  <option value="viewer">可查看</option>
                  <option value="editor">可编辑</option>
                </select>
                <button
                  className="btn btn-primary btn-sm"
                  disabled={!permDept || permBusy}
                  onClick={() => void addOrgPermission()}
                >
                  添加组织
                </button>
              </div>
            )}
          </div>

          <div className="docs-perm-section-title">个人权限</div>
          <div className="docs-perm-list">
            {perms.map((p) => (
              <div key={p.user_id} className="docs-perm-row">
                <Avatar name={p.display_name} color={p.avatar_color} size={28} />
                <div className="docs-perm-info">
                  <span className="docs-perm-name">{p.display_name}</span>
                  <span className="docs-perm-sub">@{p.username}</span>
                </div>
                <select
                  value={p.role}
                  disabled={permBusy}
                  onChange={(e) => void updatePermission(p.user_id, e.target.value)}
                >
                  <option value="owner">所有者</option>
                  <option value="editor">可编辑</option>
                  <option value="viewer">可查看</option>
                </select>
                <button
                  className="icon-btn danger-text"
                  title="移除个人权限"
                  disabled={permBusy}
                  onClick={() => void removePermission(p.user_id)}
                >
                  ×
                </button>
              </div>
            ))}
            {perms.length === 0 && <div className="empty-small">暂无单独授权的成员</div>}
          </div>
          <div className="docs-perm-add">
            <select value={permUser} onChange={(e) => setPermUser(e.target.value)}>
              <option value="">选择成员…</option>
              {permCandidates.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.display_name}（@{m.username}）
                </option>
              ))}
            </select>
            <select value={permRole} onChange={(e) => setPermRole(e.target.value)}>
              <option value="viewer">可查看</option>
              <option value="editor">可编辑</option>
              <option value="owner">所有者</option>
            </select>
            <button
              className="btn btn-primary btn-sm"
              disabled={!permUser || permBusy}
              onClick={() => void addPermission()}
            >
              添加个人
            </button>
          </div>
        </>
      ) : (
        <div className="settings-hint">
          你当前对这个{kind === 'folder' ? '文件夹' : '文档'}拥有「{ROLE_LABELS[target.role || ''] || target.role}」权限，如需调整请联系所有者。
        </div>
      )}
    </>
  )
}
