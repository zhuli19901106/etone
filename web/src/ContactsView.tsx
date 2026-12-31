import { friendlyError } from './errors'
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { api } from './api'
import { usePersistentState } from './persist'
import type { Department, Org, OrgInvite, OrgMember } from './types'
import { Avatar } from './components/Avatar'
import { DepartmentModal } from './DepartmentModal'

interface Props {
  org: Org
  members: OrgMember[]
  departments: Department[]
  online: Set<string>
  initialDeptId?: string | null
  onDeptChange?: (deptId: string | null) => void
  onRefresh: () => void
  onOpenDirect: (userId: string) => void
  onOpenProfile: (userId: string) => void
  notify: (msg: string) => void
}

const PAGE_SIZE = 20

export function ContactsView({
  org,
  members,
  departments,
  online,
  initialDeptId,
  onDeptChange,
  onRefresh,
  onOpenDirect,
  onOpenProfile,
  notify,
}: Props) {
  const [selectedDept, setSelectedDept] = useState<string | null>(() =>
    initialDeptId && departments.some((d) => d.id === initialDeptId) ? initialDeptId : null,
  )
  const [collapsedDepts, setCollapsedDepts] = useState<Set<string>>(new Set())
  const [invites, setInvites] = useState<OrgInvite[]>([])
  const [dirMembers, setDirMembers] = useState<OrgMember[]>([])
  const [dirTotal, setDirTotal] = useState(0)
  const [dirPage, setDirPage] = usePersistentState<number>(`contacts_page:${org.id}`, 1)
  const [dirQuery, setDirQuery] = usePersistentState<string>(`contacts_query:${org.id}`, '')
  const [dirLoading, setDirLoading] = useState(true)
  const [dirError, setDirError] = useState('')
  const [dirTick, setDirTick] = useState(0)
  const appliedDeptRef = useRef<string | null | undefined>(undefined)
  const prevOrgRef = useRef(org.id)
  const [deptModal, setDeptModal] = useState<
    { mode: 'create'; parentId: string | null } | { mode: 'edit'; dept: Department } | null
  >(null)
  const [deptBusy, setDeptBusy] = useState(false)
  const [deptErr, setDeptErr] = useState('')
  const isAdmin = org.role === 'owner' || org.role === 'admin'
  const isOwner = org.role === 'owner'

  useEffect(() => {
    if (prevOrgRef.current === org.id) return
    prevOrgRef.current = org.id
    setSelectedDept(null)
    setCollapsedDepts(new Set())
    appliedDeptRef.current = undefined
    setDirPage(1)
    setDirQuery('')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [org.id])

  // Keep the selected department in sync with the URL route. On first mount
  // restore the department from /contacts/<id>; later changes come from the
  // global search / back-forward navigation.
  useEffect(() => {
    if (!departments.length && initialDeptId) return
    const target = initialDeptId && departments.some((d) => d.id === initialDeptId) ? initialDeptId : null
    if (appliedDeptRef.current === target) return
    const isFirst = appliedDeptRef.current === undefined
    appliedDeptRef.current = target
    setSelectedDept(target)
    if (!isFirst) {
      setDirPage(1)
      setDirQuery('')
    }
    if (target) {
      setCollapsedDepts((prev) => {
        const next = new Set(prev)
        const byId = new Map(departments.map((d) => [d.id, d]))
        let cur = byId.get(target)
        const seen = new Set<string>()
        while (cur && !seen.has(cur.id)) {
          seen.add(cur.id)
          if (cur.parent_id) next.delete(cur.parent_id)
          cur = cur.parent_id ? byId.get(cur.parent_id) : undefined
        }
        return next
      })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialDeptId, departments])

  useEffect(() => {
    if (!isAdmin) {
      setInvites([])
      return
    }
    let alive = true
    api
      .listInvites()
      .then((list) => {
        if (alive) setInvites(list)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [org.id, isAdmin, members.length])

  useEffect(() => {
    let alive = true
    setDirLoading(true)
    setDirError('')
    const timer = window.setTimeout(
      () => {
        api
          .orgDirectory({
            q: dirQuery.trim() || undefined,
            department_id: selectedDept || undefined,
            page: dirPage,
            page_size: PAGE_SIZE,
          })
          .then((res) => {
            if (!alive) return
            setDirMembers(res.members || [])
            setDirTotal(res.total || 0)
          })
          .catch((err) => {
            if (!alive) return
            setDirMembers([])
            setDirTotal(0)
            setDirError(friendlyError(err, '成员加载失败，请稍后重试'))
          })
          .finally(() => {
            if (alive) setDirLoading(false)
          })
      },
      dirQuery.trim() ? 250 : 0,
    )
    return () => {
      alive = false
      window.clearTimeout(timer)
    }
  }, [org.id, selectedDept, dirPage, dirQuery, dirTick])

  const totalPages = Math.max(1, Math.ceil(dirTotal / PAGE_SIZE))
  useEffect(() => {
    if (dirPage > totalPages) setDirPage(totalPages)
  }, [dirPage, totalPages])

  const childrenMap = useMemo(() => {
    const map = new Map<string | null, Department[]>()
    const ids = new Set(departments.map((d) => d.id))
    for (const d of departments) {
      const key = d.parent_id && ids.has(d.parent_id) ? d.parent_id : null
      const list = map.get(key) || []
      list.push(d)
      map.set(key, list)
    }
    return map
  }, [departments])

  const deptSubtreeCounts = useMemo(() => {
    const counts = new Map<string, number>()
    const walk = (dept: Department): Set<string> => {
      const set = new Set<string>(dept.member_ids || [])
      for (const child of childrenMap.get(dept.id) || []) {
        for (const id of walk(child)) set.add(id)
      }
      counts.set(dept.id, set.size)
      return set
    }
    for (const root of childrenMap.get(null) || []) walk(root)
    for (const d of departments) {
      if (!counts.has(d.id)) counts.set(d.id, (d.member_ids || []).length)
    }
    return counts
  }, [departments, childrenMap])

  const deptById = useMemo(() => new Map(departments.map((d) => [d.id, d])), [departments])
  const currentDept = selectedDept ? deptById.get(selectedDept) || null : null
  const deptPath = useMemo(() => {
    const path: Department[] = []
    const seen = new Set<string>()
    let cur = currentDept
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id)
      path.unshift(cur)
      cur = cur.parent_id ? deptById.get(cur.parent_id) || null : null
    }
    return path
  }, [currentDept, deptById])
  const deptLeader = currentDept?.leader_id ? members.find((m) => m.id === currentDept.leader_id) || null : null

  function refreshDirectory() {
    setDirTick((t) => t + 1)
    onRefresh()
  }

  function selectDept(id: string | null) {
    setSelectedDept(id)
    setDirPage(1)
    appliedDeptRef.current = id
    onDeptChange?.(id)
  }

  function toggleDept(id: string) {
    setCollapsedDepts((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  function openCreateDept(parentId: string | null) {
    setDeptErr('')
    setDeptModal({ mode: 'create', parentId })
  }

  function openEditDept(dept: Department) {
    setDeptErr('')
    setDeptModal({ mode: 'edit', dept })
  }

  async function submitDeptModal(name: string, parentId: string | null) {
    if (!deptModal || deptBusy) return
    setDeptBusy(true)
    setDeptErr('')
    try {
      if (deptModal.mode === 'create') {
        await api.createDepartment(name, parentId)
        if (parentId) {
          setCollapsedDepts((prev) => {
            const next = new Set(prev)
            next.delete(parentId)
            return next
          })
        }
        notify('部门已创建')
      } else {
        await api.updateDepartment(deptModal.dept.id, { name, parent_id: parentId })
        notify('部门已更新')
      }
      setDeptModal(null)
      refreshDirectory()
    } catch (err) {
      setDeptErr(friendlyError(err, '保存部门失败'))
    } finally {
      setDeptBusy(false)
    }
  }

  async function removeDepartment(dept: Department) {
    if (!window.confirm(`确定删除部门「${dept.name}」？其子部门也会一起删除。`)) return
    try {
      await api.deleteDepartment(dept.id)
      if (selectedDept === dept.id) {
        setSelectedDept(null)
        appliedDeptRef.current = null
        onDeptChange?.(null)
      }
      notify('部门已删除')
      refreshDirectory()
    } catch (err) {
      notify(friendlyError(err, '删除部门失败'))
    }
  }

  function inviteLink(code: string) {
    return `${window.location.origin}/?invite=${code}`
  }

  async function createInvite() {
    try {
      const inv = await api.createInvite(0, 0)
      setInvites((prev) => [inv, ...prev])
      notify('已生成邀请链接，点击「复制链接」发给对方即可')
    } catch (err) {
      notify(friendlyError(err, '生成邀请失败'))
    }
  }

  async function copyInvite(code: string) {
    const link = inviteLink(code)
    try {
      await navigator.clipboard.writeText(link)
      notify('邀请链接已复制')
    } catch {
      window.prompt('复制邀请链接：', link)
    }
  }

  async function revokeInvite(id: string) {
    if (!window.confirm('确定撤销这个邀请？撤销后该链接无法再加入组织。')) return
    try {
      await api.revokeInvite(id)
      setInvites((prev) => prev.map((i) => (i.id === id ? { ...i, revoked: true } : i)))
      notify('已撤销邀请')
    } catch (err) {
      notify(friendlyError(err, '撤销邀请失败'))
    }
  }

  async function updateRole(member: OrgMember, role: string) {
    try {
      await api.updateMemberRole(member.id, role)
      notify(`已将 ${member.display_name} 设为${role === 'admin' ? '管理员' : '成员'}`)
      refreshDirectory()
    } catch (err) {
      notify(friendlyError(err, '更新角色失败'))
      refreshDirectory()
    }
  }

  function renderDept(dept: Department, depth: number) {
    const kids = childrenMap.get(dept.id) || []
    const open = !collapsedDepts.has(dept.id)
    return (
      <div key={dept.id}>
        <div
          className={`dept-row${selectedDept === dept.id ? ' active' : ''}`}
          style={{ paddingLeft: 4 + depth * 16 }}
        >
          <button
            type="button"
            className="dept-twisty"
            title={kids.length ? (open ? '收起' : '展开') : ''}
            disabled={kids.length === 0}
            onClick={(e) => {
              e.stopPropagation()
              if (kids.length) toggleDept(dept.id)
            }}
          >
            {kids.length ? (open ? '▾' : '▸') : ''}
          </button>
          <button type="button" className="dept-name" onClick={() => selectDept(dept.id)} title={dept.name}>
            <span className="dept-icon">🗂</span>
            <span className="dept-label-text">{dept.name}</span>
            <span className="dept-count">{deptSubtreeCounts.get(dept.id) ?? dept.member_ids.length}</span>
          </button>
          {isAdmin && (
            <>
              <button
                type="button"
                className="dept-addchild"
                title="新建子部门"
                onClick={(e) => {
                  e.stopPropagation()
                  openCreateDept(dept.id)
                }}
              >
                ＋
              </button>
              <button
                type="button"
                className="dept-del"
                title="删除部门"
                onClick={(e) => {
                  e.stopPropagation()
                  void removeDepartment(dept)
                }}
              >
                ×
              </button>
            </>
          )}
        </div>
        {open && kids.map((k) => renderDept(k, depth + 1))}
      </div>
    )
  }

  return (
    <>
      <section className="list-pane contacts-pane">
        <header className="list-header">
          <div className="list-title">通讯录</div>
          {isAdmin && (
            <button className="icon-btn" title="新建部门" onClick={() => openCreateDept(selectedDept)}>
              ＋
            </button>
          )}
        </header>
        <div className="org-summary">
          <div className="org-summary-name">{org.name}</div>
          <div className="org-summary-sub">
            {org.is_personal ? '个人组织' : '团队组织'} · {org.role === 'owner' ? '所有者' : org.role === 'admin' ? '管理员' : '成员'}
          </div>
        </div>
        <div className="dept-tree">
          <div className={`dept-row${selectedDept === null ? ' active' : ''}`} style={{ paddingLeft: 4 }}>
            <span className="dept-twisty" />
            <button type="button" className="dept-name" onClick={() => selectDept(null)}>
              <span className="dept-icon">👥</span>
              <span className="dept-label-text">全部成员</span>
              <span className="dept-count">{members.length}</span>
            </button>
          </div>
          {(childrenMap.get(null) || []).map((d) => renderDept(d, 0))}
          {departments.length === 0 && (
            <div className="empty-small">还没有部门{isAdmin ? '，点右上角 ＋ 创建' : ''}</div>
          )}
        </div>
      </section>

      <section className="main-pane contacts-main">
        <header className="chat-header">
          <div className="chat-title-wrap">
            <div className="directory-crumbs">
              <button type="button" onClick={() => selectDept(null)}>
                全部成员
              </button>
              {deptPath.map((d) => (
                <span key={d.id} className="dir-crumb">
                  <span className="dir-crumb-sep">›</span>
                  <button type="button" onClick={() => selectDept(d.id)}>
                    {d.name}
                  </button>
                </span>
              ))}
            </div>
            <div className="chat-title">{currentDept ? currentDept.name : '全部成员'}</div>
            <div className="chat-sub">
              {dirTotal} 位成员{currentDept ? ` · 负责人：${deptLeader ? deptLeader.display_name : '未设置'}` : ''}
            </div>
          </div>
          {isAdmin && currentDept && (
            <div className="chat-actions">
              <button className="btn btn-ghost btn-sm" onClick={() => openCreateDept(currentDept.id)}>
                新建子部门
              </button>
              <button className="btn btn-ghost btn-sm" onClick={() => openEditDept(currentDept)}>
                编辑部门
              </button>
              <button
                className="btn btn-ghost btn-sm danger-text"
                onClick={() => void removeDepartment(currentDept)}
              >
                删除当前部门
              </button>
            </div>
          )}
        </header>
        <div className="contacts-body">
          {currentDept && (
            <div className="dept-leader-row">
              <span className="dept-leader-label">部门负责人</span>
              {isAdmin ? (
                <select
                  value={currentDept.leader_id || ''}
                  onChange={async (e) => {
                    try {
                      await api.updateDepartment(currentDept.id, { leader_id: e.target.value || null })
                      notify('部门负责人已更新')
                      refreshDirectory()
                    } catch (err) {
                      notify(friendlyError(err, '设置负责人失败'))
                    }
                  }}
                >
                  <option value="">未设置</option>
                  {members.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.display_name} (@{m.username})
                    </option>
                  ))}
                </select>
              ) : (
                <span>{deptLeader ? deptLeader.display_name : '未设置'}</span>
              )}
            </div>
          )}
          {isAdmin && (
            <div className="invite-panel">
              <div className="invite-panel-head">
                <div>
                  <div className="invite-title">邀请成员加入本组织</div>
                  <div className="invite-sub">生成邀请链接或邀请码，对方打开链接（或输入邀请码）登录后即可加入</div>
                </div>
                <button className="btn btn-primary btn-sm" onClick={createInvite}>
                  生成邀请链接
                </button>
              </div>
              {invites.length > 0 && (
                <div className="invite-list">
                  {invites.map((inv) => {
                    const active =
                      !inv.revoked &&
                      (inv.max_uses === 0 || inv.used_count < inv.max_uses) &&
                      (!inv.expires_at || new Date(inv.expires_at).getTime() > Date.now())
                    return (
                      <div className={`invite-row${active ? '' : ' inactive'}`} key={inv.id}>
                        <code className="invite-code">{inv.code}</code>
                        <span className="invite-meta">
                          已加入 {inv.used_count} 人{inv.revoked ? ' · 已撤销' : active ? ' · 有效' : ' · 已失效'}
                        </span>
                        {active && (
                          <>
                            <button className="btn btn-ghost btn-sm" onClick={() => copyInvite(inv.code)}>
                              复制链接
                            </button>
                            <button className="btn btn-ghost btn-sm danger-text" onClick={() => void revokeInvite(inv.id)}>
                              撤销
                            </button>
                          </>
                        )}
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          )}
          {isAdmin && (
            <AddMemberForm
              onRefresh={() => {
                setDirTick((t) => t + 1)
                onRefresh()
              }}
              notify={notify}
            />
          )}
          <div className="directory-toolbar">
            <input
              className="directory-search"
              value={dirQuery}
              onChange={(e) => {
                setDirQuery(e.target.value)
                setDirPage(1)
              }}
              placeholder={currentDept ? `搜索「${currentDept.name}」成员姓名或用户名…` : '搜索本组织成员姓名或用户名…'}
            />
            <span className="directory-count">
              {dirQuery.trim() ? `找到 ${dirTotal} 人` : `共 ${dirTotal} 人`}
            </span>
          </div>
          {dirError ? (
            <div className="docs-empty-note">
              {dirError}
              <button type="button" className="link-btn" onClick={() => setDirTick((t) => t + 1)}>
                重试
              </button>
            </div>
          ) : dirLoading ? (
            <div className="empty-small">正在加载成员…</div>
          ) : (
            <>
              <div className="member-list">
                {dirMembers.map((m) => {
                  const inDept = !!currentDept && m.department_ids.includes(currentDept.id)
                  const deptNames = m.department_ids
                    .map((id) => deptById.get(id)?.name)
                    .filter((x): x is string => !!x)
                  return (
                    <div className="member-row" key={m.id}>
                      <button className="member-profile-btn" title="查看资料" onClick={() => onOpenProfile(m.id)}>
                        <Avatar name={m.display_name} color={m.avatar_color} size={40} online={online.has(m.id)} />
                        <div className="member-info">
                          <div className="member-name-line">
                            <span className="member-name">{m.display_name}</span>
                            {m.role === 'owner' && <span className="tag tag-owner">所有者</span>}
                            {m.role === 'admin' && <span className="tag tag-admin">管理员</span>}
                            {m.is_super_admin ? (
                              <span className="tag tag-super">超级管理员</span>
                            ) : (
                              m.is_platform_admin && <span className="tag tag-platform">平台管理员</span>
                            )}
                          </div>
                          <div className="member-sub">
                            @{m.username}
                            {m.title ? ` · ${m.title}` : ''}
                          </div>
                          {deptNames.length > 0 && <div className="member-dept-line">{deptNames.join(' · ')}</div>}
                        </div>
                      </button>
                      <div className="member-actions">
                        {isOwner && m.role !== 'owner' && (
                          <select
                            className="role-select"
                            value={m.role}
                            onChange={(e) => updateRole(m, e.target.value)}
                          >
                            <option value="member">成员</option>
                            <option value="admin">管理员</option>
                          </select>
                        )}
                        <button className="btn btn-ghost btn-sm" onClick={() => onOpenDirect(m.id)}>
                          发消息
                        </button>
                        {isAdmin && currentDept && (
                          <button
                            className="btn btn-ghost btn-sm"
                            onClick={async () => {
                              try {
                                if (inDept) await api.removeDeptMember(currentDept.id, m.id)
                                else await api.addDeptMember(currentDept.id, m.id)
                                notify(inDept ? `已将 ${m.display_name} 移出本部门` : `已将 ${m.display_name} 加入本部门`)
                                refreshDirectory()
                              } catch (err) {
                                notify(friendlyError(err, '操作失败'))
                              }
                            }}
                          >
                            {inDept ? '移出本部门' : '加入本部门'}
                          </button>
                        )}
                        {isAdmin && m.role !== 'owner' && (
                          <button
                            className="btn btn-ghost btn-sm danger-text"
                            onClick={async () => {
                              if (!window.confirm(`确定把 ${m.display_name} 移出组织「${org.name}」？`)) return
                              try {
                                await api.removeMember(m.id)
                                notify('已移出组织')
                                refreshDirectory()
                              } catch (err) {
                                notify(friendlyError(err, '移除失败'))
                              }
                            }}
                          >
                            移出组织
                          </button>
                        )}
                      </div>
                    </div>
                  )
                })}
                {dirMembers.length === 0 && (
                  <div className="empty-small">{dirQuery.trim() ? '没有匹配的成员' : '该部门暂无成员'}</div>
                )}
              </div>
              {totalPages > 1 && (
                <div className="pager-bar">
                  <span className="pager-info">
                    第 {dirPage} / {totalPages} 页 · 共 {dirTotal} 人
                  </span>
                  <div className="pager-actions">
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      disabled={dirPage <= 1}
                      onClick={() => setDirPage((p) => Math.max(1, p - 1))}
                    >
                      上一页
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      disabled={dirPage >= totalPages}
                      onClick={() => setDirPage((p) => Math.min(totalPages, p + 1))}
                    >
                      下一页
                    </button>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </section>

      {deptModal && (
        <DepartmentModal
          title={deptModal.mode === 'create' ? '新建部门' : '编辑部门'}
          departments={departments}
          initialName={deptModal.mode === 'edit' ? deptModal.dept.name : ''}
          initialParentId={
            deptModal.mode === 'create' ? deptModal.parentId : deptModal.dept.parent_id || null
          }
          excludeId={deptModal.mode === 'edit' ? deptModal.dept.id : undefined}
          confirmLabel={deptModal.mode === 'create' ? '创建' : '保存'}
          busy={deptBusy}
          error={deptErr}
          onSubmit={submitDeptModal}
          onClose={() => {
            setDeptModal(null)
            setDeptErr('')
          }}
        />
      )}
    </>
  )
}

function AddMemberForm({ onRefresh, notify }: { onRefresh: () => void; notify: (msg: string) => void }) {
  const [username, setUsername] = useState('')
  const [role, setRole] = useState('member')
  const [busy, setBusy] = useState(false)

  async function submit(e: FormEvent) {
    e.preventDefault()
    if (!username.trim() || busy) return
    setBusy(true)
    try {
      await api.addMember(username.trim(), role)
      setUsername('')
      setRole('member')
      notify('已添加成员')
      onRefresh()
    } catch (err) {
      notify(friendlyError(err, '添加失败'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <form className="add-member-form" onSubmit={submit}>
      <span className="add-member-label">按用户名添加</span>
      <input value={username} onChange={(e) => setUsername(e.target.value)} placeholder="输入对方用户名（需已注册，如 zhangsan）" />
      <select value={role} onChange={(e) => setRole(e.target.value)}>
        <option value="member">成员</option>
        <option value="admin">管理员</option>
      </select>
      <button className="btn btn-primary btn-sm" disabled={busy || !username.trim()}>
        添加
      </button>
    </form>
  )
}
