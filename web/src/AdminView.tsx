import { friendlyError } from './errors'
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { api } from './api'
import { usePersistentState } from './persist'
import { realtime } from './realtime'
import type {
  AdminOrg,
  AdminOverview,
  AdminUser,
  AISettings,
  AISettingsInput,
  ASRModelsStatus,
  Department,
  Org,
  OrgMember,
} from './types'
import { Avatar } from './components/Avatar'
import { DepartmentModal } from './DepartmentModal'
import { departmentPathMap, flattenDepartments } from './deptUtil'

const ADMIN_PAGE_SIZE = 20

interface Props {
  refreshOrgs: () => Promise<void>
  onSwitchOrg: (id: string) => void
  notify: (msg: string) => void
}

function roleLabel(role: string) {
  return role === 'owner' ? '所有者' : role === 'admin' ? '管理员' : '成员'
}

export function AdminView({ refreshOrgs, onSwitchOrg, notify }: Props) {
  const [overview, setOverview] = useState<AdminOverview | null>(null)
  const [loading, setLoading] = useState(true)
  const [section, setSection] = usePersistentState<'orgs' | 'users' | 'ai'>('admin_section', 'orgs')
  const [selectedOrgId, setSelectedOrgId] = usePersistentState<string | null>('admin_org', null)
  const [busy, setBusy] = useState(false)
  const [loadError, setLoadError] = useState('')
  // Platform user dimension: all users across organizations, filterable/paginated.
  const [userQuery, setUserQuery] = usePersistentState('admin_user_query', '')
  const [userOrgFilter, setUserOrgFilter] = usePersistentState('admin_user_org_filter', '')
  const [userPage, setUserPage] = usePersistentState('admin_user_page', 1)
  const [userRows, setUserRows] = useState<AdminUser[]>([])
  const [userTotal, setUserTotal] = useState(0)
  const [usersLoading, setUsersLoading] = useState(false)
  const [usersError, setUsersError] = useState('')
  // Organization dimension: department tree + members, paginated.
  const [adminDepts, setAdminDepts] = useState<Department[]>([])
  const [adminDeptLoading, setAdminDeptLoading] = useState(false)
  const [adminDeptError, setAdminDeptError] = useState('')
  const [adminDeptId, setAdminDeptId] = usePersistentState<string | null>('admin_dept', null)
  const [collapsedAdminDepts, setCollapsedAdminDepts] = useState<Set<string>>(new Set())
  const [orgQuery, setOrgQuery] = usePersistentState('admin_org_query', '')
  const [orgPage, setOrgPage] = usePersistentState('admin_org_page', 1)
  const [orgRows, setOrgRows] = useState<AdminUser[]>([])
  const [orgTotal, setOrgTotal] = useState(0)
  const [orgMembersLoading, setOrgMembersLoading] = useState(false)
  const [orgMembersError, setOrgMembersError] = useState('')
  const [adminAddUsername, setAdminAddUsername] = usePersistentState('admin_add_username', '')
  const [adminAddRole, setAdminAddRole] = usePersistentState('admin_add_role', 'member')
  const [deptModal, setDeptModal] = useState<
    { mode: 'create'; parentId: string | null } | { mode: 'edit'; dept: Department } | null
  >(null)
  const [deptBusy, setDeptBusy] = useState(false)
  const [deptErr, setDeptErr] = useState('')
  const [aiSettings, setAiSettings] = useState<AISettings | null>(null)
  const [aiForm, setAiForm] = useState<AISettingsInput | null>(null)
  const [llmKey, setLlmKey] = useState('')
  const [asrKey, setAsrKey] = useState('')
  const [aiLoading, setAiLoading] = useState(false)
  const [aiSaving, setAiSaving] = useState(false)
  const [aiMsg, setAiMsg] = useState('')
  const [aiErr, setAiErr] = useState('')
  const [asrModels, setAsrModels] = useState<ASRModelsStatus | null>(null)
  const [asrErr, setAsrErr] = useState('')
  const asrWasDownloadingRef = useRef(false)
  const notifyRef = useRef(notify)
  notifyRef.current = notify

  const reload = useCallback(async () => {
    setLoadError('')
    try {
      const data = await api.adminOverview()
      setOverview(data)
      setLoadError('')
      setSelectedOrgId((prev) => {
        if (prev && data.orgs.some((o) => o.id === prev)) return prev
        return data.orgs.find((o) => !o.is_personal)?.id || null
      })
    } catch (err) {
      const msg = friendlyError(err, '管理数据加载失败，请稍后重试')
      setLoadError(msg)
      notifyRef.current(msg)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    reload()
  }, [reload])

  useEffect(() => {
    if (section !== 'ai' || aiLoading) return
    // load lazily the first time the AI tab is opened (and allow manual refresh)
    if (aiForm && !aiErr) return
    void loadAiSettings()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [section])

  async function loadAiSettings() {
    setAiLoading(true)
    setAiErr('')
    try {
      const s = await api.getAiSettings()
      setAiSettings(s)
      const isQwen = s.asr_provider === 'qwen'
      setAiForm({
        llm_enabled: s.llm_enabled,
        llm_base_url: s.llm_base_url,
        llm_api_key: '',
        llm_model: s.llm_model,
        asr_provider: isQwen ? 'qwen' : 'sensevoice',
        asr_base_url: s.asr_base_url,
        asr_api_key: '',
        asr_model: isQwen ? s.asr_model || 'Qwen/Qwen3-ASR-1.7B' : s.asr_model || 'SenseVoiceSmall',
        asr_language: s.asr_language || (isQwen ? '' : 'zh'),
        whisper_binary: s.whisper_binary,
        whisper_model_path: s.whisper_model_path,
      })
      setLlmKey('')
      setAsrKey('')
    } catch (err) {
      setAiErr(friendlyError(err, '加载 AI 配置失败'))
    } finally {
      setAiLoading(false)
    }
  }

  async function saveAiSettings() {
    if (!aiForm || aiSaving) return
    setAiSaving(true)
    setAiMsg('')
    setAiErr('')
    try {
      const saved = await api.saveAiSettings({ ...aiForm, llm_api_key: llmKey, asr_api_key: asrKey })
      setAiSettings(saved)
      setLlmKey('')
      setAsrKey('')
      setAiMsg('AI 配置已保存')
      notifyRef.current('AI 配置已保存')
      void loadAsrModels(true)
    } catch (err) {
      setAiErr(friendlyError(err, '保存 AI 配置失败'))
    } finally {
      setAiSaving(false)
    }
  }

  const asrDownloading =
    !!asrModels &&
    (asrModels.runtime.state?.status === 'downloading' ||
      asrModels.models.some((m) => m.state?.status === 'downloading'))

  useEffect(() => {
    if (section !== 'ai' || asrModels) return
    void loadAsrModels()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [section])

  useEffect(() => {
    if (!asrDownloading) return
    const timer = window.setInterval(() => {
      void loadAsrModels(true)
    }, 900)
    return () => window.clearInterval(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [asrDownloading])

  useEffect(() => {
    const was = asrWasDownloadingRef.current
    asrWasDownloadingRef.current = asrDownloading
    if (was && !asrDownloading && section === 'ai') {
      void loadAiSettings()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [asrDownloading, section])

  async function loadAsrModels(silent = false) {
    try {
      const st = await api.getAsrModels()
      setAsrModels(st)
      if (!silent) setAsrErr('')
    } catch (err) {
      if (!silent) setAsrErr(friendlyError(err, '加载本地语音模型失败'))
    }
  }

  async function downloadRuntime() {
    setAsrErr('')
    try {
      await api.downloadAsrRuntime()
      await loadAsrModels(true)
    } catch (err) {
      setAsrErr(friendlyError(err, '下载运行引擎失败'))
    }
  }

  async function downloadModel(id: string) {
    setAsrErr('')
    try {
      await api.downloadAsrModel(id)
      await loadAsrModels(true)
    } catch (err) {
      setAsrErr(friendlyError(err, '下载模型失败'))
    }
  }

  async function activateModel(id: string) {
    setAsrErr('')
    setAiMsg('')
    try {
      const cfg = await api.activateAsrModel(id)
      setAiSettings(cfg)
      setAiForm((prev) =>
        prev
          ? {
              ...prev,
              asr_provider: 'sensevoice',
              asr_base_url: cfg.asr_base_url,
              asr_model: cfg.asr_model,
              asr_language: cfg.asr_language,
              whisper_binary: cfg.whisper_binary,
              whisper_model_path: cfg.whisper_model_path,
            }
          : prev,
      )
      await loadAsrModels(true)
      setAiMsg('已启用本地 SenseVoice Small 模型，会议转写将在本机完成')
      notifyRef.current('已启用本地 SenseVoice Small 模型')
    } catch (err) {
      setAsrErr(friendlyError(err, '启用模型失败'))
    }
  }

  async function deleteModel(id: string) {
    if (!window.confirm('确定删除本地 SenseVoice Small 模型文件？')) return
    setAsrErr('')
    try {
      await api.deleteAsrModel(id)
      await loadAiSettings()
      await loadAsrModels(true)
    } catch (err) {
      setAsrErr(friendlyError(err, '删除模型失败'))
    }
  }

  function updateAiForm(patch: Partial<AISettingsInput>) {
    setAiForm((prev) => (prev ? { ...prev, ...patch } : prev))
    setAiMsg('')
  }

  function selectAsrMode(mode: 'sensevoice' | 'qwen') {
    if (!aiForm || aiForm.asr_provider === mode) return
    if (mode === 'qwen') {
      const prevModel = (aiForm.asr_model || '').trim()
      const keepModel = prevModel && !/^(sensevoicesmall|whisper-1)$/i.test(prevModel)
      updateAiForm({
        asr_provider: 'qwen',
        asr_model: keepModel ? prevModel : 'Qwen/Qwen3-ASR-1.7B',
        asr_language: aiForm.asr_provider === 'qwen' ? aiForm.asr_language : '',
      })
    } else {
      updateAiForm({ asr_provider: 'sensevoice' })
    }
  }

  useEffect(() => {
    const off = realtime.addListener((ev) => {
      if (ev.type === 'org.member.changed' || ev.type === 'org.removed') reload()
    })
    return off
  }, [reload])

  const selectedOrg = useMemo(
    () => overview?.orgs.find((o) => o.id === selectedOrgId) || null,
    [overview, selectedOrgId],
  )

  const userTotalPages = Math.max(1, Math.ceil(userTotal / ADMIN_PAGE_SIZE))
  const orgTotalPages = Math.max(1, Math.ceil(orgTotal / ADMIN_PAGE_SIZE))

  // Platform dimension: all users, server-side search + org filter + pagination.
  useEffect(() => {
    if (section !== 'users') return
    let alive = true
    setUsersLoading(true)
    setUsersError('')
    const timer = window.setTimeout(
      () => {
        api
          .adminUsers({
            q: userQuery,
            org_id: userOrgFilter || undefined,
            page: userPage,
            page_size: ADMIN_PAGE_SIZE,
          })
          .then((res) => {
            if (!alive) return
            setUserRows(res.users || [])
            setUserTotal(res.total || 0)
          })
          .catch((err) => {
            if (!alive) return
            setUserRows([])
            setUserTotal(0)
            setUsersError(friendlyError(err, '用户加载失败，请稍后重试'))
          })
          .finally(() => {
            if (alive) setUsersLoading(false)
          })
      },
      userQuery.trim() ? 250 : 0,
    )
    return () => {
      alive = false
      window.clearTimeout(timer)
    }
  }, [section, userQuery, userOrgFilter, userPage, overview])

  useEffect(() => {
    if (userPage > userTotalPages) setUserPage(userTotalPages)
  }, [userPage, userTotalPages])

  // Organization dimension: department tree for selected org.
  useEffect(() => {
    if (section !== 'orgs' || !selectedOrgId) {
      setAdminDepts([])
      setAdminDeptError('')
      setAdminDeptLoading(false)
      return
    }
    let alive = true
    setAdminDeptLoading(true)
    setAdminDeptError('')
    api
      .adminListDepartments(selectedOrgId)
      .then((list) => {
        if (!alive) return
        setAdminDepts(list || [])
        setAdminDeptId((prev) => (prev && (list || []).some((d) => d.id === prev) ? prev : null))
      })
      .catch((err) => {
        if (!alive) return
        setAdminDepts([])
        setAdminDeptError(friendlyError(err, '部门加载失败，请稍后重试'))
      })
      .finally(() => {
        if (alive) setAdminDeptLoading(false)
      })
    return () => {
      alive = false
    }
  }, [section, selectedOrgId, overview])

  // Organization dimension: members of selected org/department, paginated.
  useEffect(() => {
    if (section !== 'orgs' || !selectedOrgId) {
      setOrgRows([])
      setOrgTotal(0)
      setOrgMembersError('')
      setOrgMembersLoading(false)
      return
    }
    let alive = true
    setOrgMembersLoading(true)
    setOrgMembersError('')
    const timer = window.setTimeout(
      () => {
        api
          .adminUsers({
            q: orgQuery,
            org_id: selectedOrgId,
            department_id: adminDeptId || undefined,
            page: orgPage,
            page_size: ADMIN_PAGE_SIZE,
          })
          .then((res) => {
            if (!alive) return
            setOrgRows(res.users || [])
            setOrgTotal(res.total || 0)
          })
          .catch((err) => {
            if (!alive) return
            setOrgRows([])
            setOrgTotal(0)
            setOrgMembersError(friendlyError(err, '成员加载失败，请稍后重试'))
          })
          .finally(() => {
            if (alive) setOrgMembersLoading(false)
          })
      },
      orgQuery.trim() ? 250 : 0,
    )
    return () => {
      alive = false
      window.clearTimeout(timer)
    }
  }, [section, selectedOrgId, adminDeptId, orgQuery, orgPage, overview])

  useEffect(() => {
    if (orgPage > orgTotalPages) setOrgPage(orgTotalPages)
  }, [orgPage, orgTotalPages])

  const adminChildrenMap = useMemo(() => {
    const map = new Map<string | null, Department[]>()
    const ids = new Set(adminDepts.map((d) => d.id))
    for (const d of adminDepts) {
      const key = d.parent_id && ids.has(d.parent_id) ? d.parent_id : null
      const list = map.get(key) || []
      list.push(d)
      map.set(key, list)
    }
    return map
  }, [adminDepts])
  const adminDeptPathMap = useMemo(() => departmentPathMap(flattenDepartments(adminDepts)), [adminDepts])
  const adminDeptCounts = useMemo(() => {
    const counts = new Map<string, number>()
    const walk = (dept: Department): Set<string> => {
      const set = new Set<string>(dept.member_ids || [])
      for (const child of adminChildrenMap.get(dept.id) || []) {
        for (const id of walk(child)) set.add(id)
      }
      counts.set(dept.id, set.size)
      return set
    }
    for (const root of adminChildrenMap.get(null) || []) walk(root)
    for (const d of adminDepts) {
      if (!counts.has(d.id)) counts.set(d.id, (d.member_ids || []).length)
    }
    return counts
  }, [adminDepts, adminChildrenMap])
  const adminSelectedDept = adminDeptId ? adminDepts.find((d) => d.id === adminDeptId) || null : null

  function selectAdminOrg(id: string) {
    setSelectedOrgId(id)
    setAdminDeptId(null)
    setOrgQuery('')
    setOrgPage(1)
    setCollapsedAdminDepts(new Set())
  }

  async function createOrg() {
    const name = window.prompt('输入新组织名称：')
    if (!name || !name.trim()) return
    setBusy(true)
    try {
      const created: Org = await api.createOrg(name.trim())
      await refreshOrgs()
      notifyRef.current(`已创建组织「${created.name}」`)
      setSection('orgs')
      const data = await api.adminOverview()
      setOverview(data)
      selectAdminOrg(created.id)
    } catch (err) {
      notifyRef.current(friendlyError(err, '创建组织失败'))
    } finally {
      setBusy(false)
    }
  }

  async function addMember(e?: FormEvent) {
    e?.preventDefault()
    if (!selectedOrg || !adminAddUsername.trim() || busy) return
    setBusy(true)
    try {
      await api.adminAddMember(selectedOrg.id, adminAddUsername.trim(), adminAddRole)
      notifyRef.current('已添加成员')
      setAdminAddUsername('')
      setAdminAddRole('member')
      await reload()
    } catch (err) {
      notifyRef.current(friendlyError(err, '添加成员失败'))
    } finally {
      setBusy(false)
    }
  }

  async function changeRole(orgId: string, userId: string, role: string) {
    try {
      await api.adminUpdateRole(orgId, userId, role)
      notifyRef.current('角色已更新')
      await reload()
    } catch (err) {
      notifyRef.current(friendlyError(err, '更新角色失败'))
    }
  }

  async function removeMember(org: AdminOrg, member: { id: string; display_name: string }) {
    if (!window.confirm(`确定把 ${member.display_name} 从组织「${org.name}」移出？`)) return
    try {
      await api.adminRemoveMember(org.id, member.id)
      notifyRef.current('已移出成员')
      await reload()
    } catch (err) {
      notifyRef.current(friendlyError(err, '移出成员失败'))
    }
  }

  function toggleAdminDept(id: string) {
    setCollapsedAdminDepts((prev) => {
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
    if (!deptModal || !selectedOrgId || deptBusy) return
    setDeptBusy(true)
    setDeptErr('')
    try {
      if (deptModal.mode === 'create') {
        await api.adminCreateDepartment(selectedOrgId, name, parentId)
        if (parentId) {
          setCollapsedAdminDepts((prev) => {
            const next = new Set(prev)
            next.delete(parentId)
            return next
          })
        }
        notifyRef.current('部门已创建')
      } else {
        await api.adminUpdateDepartment(selectedOrgId, deptModal.dept.id, { name, parent_id: parentId })
        notifyRef.current('部门已更新')
      }
      setDeptModal(null)
      await reload()
    } catch (err) {
      setDeptErr(friendlyError(err, '保存部门失败'))
    } finally {
      setDeptBusy(false)
    }
  }

  async function deleteAdminDept(orgId: string, dept: Department) {
    if (!window.confirm(`确定删除部门「${dept.name}」？其子部门和部门归属关系也会一起删除。`)) return
    try {
      await api.adminDeleteDepartment(orgId, dept.id)
      if (adminDeptId === dept.id) setAdminDeptId(null)
      notifyRef.current('部门已删除')
      await reload()
    } catch (err) {
      notifyRef.current(friendlyError(err, '删除部门失败'))
    }
  }

  async function toggleDeptMember(userId: string, inDept: boolean) {
    if (!selectedOrgId || !adminDeptId) return
    try {
      if (inDept) await api.adminRemoveDeptMember(selectedOrgId, adminDeptId, userId)
      else await api.adminAddDeptMember(selectedOrgId, adminDeptId, userId)
      notifyRef.current(inDept ? '已移出本部门' : '已加入本部门')
      await reload()
    } catch (err) {
      notifyRef.current(friendlyError(err, '操作失败'))
    }
  }

  function renderAdminDept(dept: Department, depth: number) {
    const kids = adminChildrenMap.get(dept.id) || []
    const open = !collapsedAdminDepts.has(dept.id)
    return (
      <div key={dept.id}>
        <div
          className={`admin-dept-row${adminDeptId === dept.id ? ' active' : ''}`}
          style={{ paddingLeft: 4 + depth * 16 }}
        >
          <button
            type="button"
            className="admin-dept-twisty"
            disabled={kids.length === 0}
            title={kids.length ? (open ? '收起' : '展开') : ''}
            onClick={() => kids.length && toggleAdminDept(dept.id)}
          >
            {kids.length ? (open ? '▾' : '▸') : ''}
          </button>
          <button
            type="button"
            className="admin-dept-name"
            title={dept.name}
            onClick={() => {
              setAdminDeptId(dept.id)
              setOrgPage(1)
            }}
          >
            <span className="admin-dept-icon">📁</span>
            <span className="admin-dept-text">{dept.name}</span>
            <span className="admin-dept-count">{adminDeptCounts.get(dept.id) ?? dept.member_ids.length}</span>
          </button>
          <button type="button" className="admin-dept-action" title="新建子部门" onClick={() => openCreateDept(dept.id)}>
            ＋
          </button>
          <button type="button" className="admin-dept-action" title="编辑部门" onClick={() => openEditDept(dept)}>
            ✎
          </button>
          <button
            type="button"
            className="admin-dept-action danger"
            title="删除部门"
            onClick={() => void deleteAdminDept(selectedOrgId || '', dept)}
          >
            ×
          </button>
        </div>
        {open && kids.map((k) => renderAdminDept(k, depth + 1))}
      </div>
    )
  }

  return (
    <>
      <section className="list-pane contacts-pane">
        <header className="list-header">
          <div className="list-title">管理后台</div>
          <button className="icon-btn" title="刷新" onClick={() => reload()}>
            ↻
          </button>
        </header>
        <nav className="admin-menu">
          <button
            className={`admin-menu-item${section === 'orgs' ? ' active' : ''}`}
            onClick={() => setSection('orgs')}
          >
            <span className="admin-menu-icon">🏢</span>
            <span className="admin-menu-text">组织管理</span>
            <span className="admin-menu-count">{overview ? overview.org_count ?? overview.orgs.length : 0}</span>
          </button>
          <button
            className={`admin-menu-item${section === 'users' ? ' active' : ''}`}
            onClick={() => setSection('users')}
          >
            <span className="admin-menu-icon">👥</span>
            <span className="admin-menu-text">用户管理</span>
            <span className="admin-menu-count">{overview ? overview.user_count ?? 0 : 0}</span>
          </button>
          <button
            className={`admin-menu-item${section === 'ai' ? ' active' : ''}`}
            onClick={() => setSection('ai')}
          >
            <span className="admin-menu-icon">🤖</span>
            <span className="admin-menu-text">AI 配置</span>
          </button>
        </nav>
        {section === 'orgs' ? (
          <div className="dept-tree admin-orgs-tree">
            <div className="admin-sub-head">
              <span>团队组织</span>
              <span className="admin-sub-count">{overview ? overview.org_count ?? overview.orgs.length : 0}</span>
            </div>
            <button className="admin-new-org" onClick={createOrg} disabled={busy}>
              ＋ 新建组织
            </button>
            {(overview?.orgs || [])
              .filter((o) => !o.is_personal)
              .map((o) => (
                <button
                  key={o.id}
                  className={`admin-org-item${o.id === selectedOrgId ? ' active' : ''}`}
                  onClick={() => selectAdminOrg(o.id)}
                >
                  <span className="admin-org-name">{o.name}</span>
                  <span className="admin-org-meta">{o.member_count} 人</span>
                </button>
              ))}
            {overview && overview.orgs.length === 0 && (
              <div className="empty-small">暂无团队组织</div>
            )}
          </div>
        ) : section === 'users' ? (
          <div className="dept-tree admin-orgs-tree">
            <div className="admin-sub-head">
              <span>全部用户</span>
              <span className="admin-sub-count">{overview ? overview.user_count ?? 0 : 0}</span>
            </div>
            <div className="admin-side-note">平台所有组织的全部注册用户，可按组织筛选、搜索并分页查看</div>
          </div>
        ) : (
          <div className="dept-tree admin-orgs-tree">
            <div className="admin-sub-head">
              <span>系统设置</span>
            </div>
            <div className="admin-side-note">会议语音识别与摘要大模型由平台管理员统一配置</div>
          </div>
        )}
      </section>

      <section className="main-pane contacts-main">
        {loading || !overview ? (
          <div className="empty-state admin-loading">
            {loadError ? (
              <>
                <div className="empty-title">管理数据暂时无法加载</div>
                <div className="empty-sub">{loadError}</div>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => {
                    setLoading(true)
                    void reload()
                  }}
                >
                  重试
                </button>
              </>
            ) : (
              '正在加载管理数据…'
            )}
          </div>
        ) : section === 'ai' ? (
          <>
            <header className="chat-header">
              <div className="chat-title-wrap">
                <div className="chat-title">AI 配置</div>
                <div className="chat-sub">全局生效：会议语音识别（本地 SenseVoice / 千问 3 ASR）与摘要大模型（LLM）</div>
              </div>
              <div className="chat-actions">
                <button className="btn btn-ghost btn-sm" disabled={aiLoading} onClick={() => void loadAiSettings()}>
                  {aiLoading ? '加载中…' : '重新加载'}
                </button>
              </div>
            </header>
            <div className="contacts-body">
              {!aiForm ? (
                <div className="empty-small">{aiErr || '正在加载 AI 配置…'}</div>
              ) : (
                <div className="ai-config">
                  <div className="ai-overview">
                    <div>
                      <div className="ai-overview-title">当前运行状态</div>
                      <div className="ai-overview-desc">
                        会议按发言人本地录音并先做静音/环境噪声检测（VAD），只对检测到人声的片段上传转写；会议结束后由大模型生成摘要并以「会议纪要」消息发到会话。
                      </div>
                    </div>
                    <div className="ai-status-row">
                      <span className={`media-chip${aiSettings?.asr_ready ? ' ok' : ''}`}>
                        🎤 语音识别：
                        {aiSettings?.asr_ready
                          ? aiSettings.asr_provider === 'qwen'
                            ? '已就绪（千问 3 ASR）'
                            : '已就绪（本地 SenseVoice）'
                          : '未开启'}
                      </span>
                      <span className={`media-chip${aiSettings?.llm_ready ? ' ok' : ''}`}>
                        🤖 会议摘要：{aiSettings?.llm_ready ? '已就绪' : '未开启'}
                      </span>
                    </div>
                  </div>

                  <section className="ai-config-section">
                    <div className="ai-section-head">
                      <div>
                        <div className="ai-config-section-title">会议摘要大模型</div>
                        <div className="ai-config-section-desc">用大模型自动整理会议摘要与最终纪要</div>
                      </div>
                      <span className={`ai-state-badge${aiSettings?.llm_ready ? ' ok' : ''}`}>
                        {aiSettings?.llm_ready ? '已就绪' : '未启用'}
                      </span>
                    </div>
                    <div className="ai-field-label">摘要生成</div>
                    <div className="ai-mode-cards" role="radiogroup" aria-label="摘要生成">
                      <button
                        type="button"
                        role="radio"
                        aria-checked={aiForm.llm_enabled}
                        className={`ai-mode-card${aiForm.llm_enabled ? ' active' : ''}`}
                        onClick={() => updateAiForm({ llm_enabled: true })}
                      >
                        <span className="ai-mode-radio" />
                        <span className="ai-mode-body">
                          <span className="ai-mode-title">启用会议摘要</span>
                          <span className="ai-mode-sub">OpenAI 兼容大模型 · 自动生成摘要</span>
                        </span>
                      </button>
                      <button
                        type="button"
                        role="radio"
                        aria-checked={!aiForm.llm_enabled}
                        className={`ai-mode-card${!aiForm.llm_enabled ? ' active' : ''}`}
                        onClick={() => updateAiForm({ llm_enabled: false })}
                      >
                        <span className="ai-mode-radio" />
                        <span className="ai-mode-body">
                          <span className="ai-mode-title">不启用</span>
                          <span className="ai-mode-sub">仅保留转写和会议纪要记录</span>
                        </span>
                      </button>
                    </div>
                    {aiForm.llm_enabled ? (
                      <div className="ai-scheme">
                        <div className="ai-scheme-head">
                          <span className="ai-scheme-title">接口配置</span>
                          <span className="ai-scheme-sub">OpenAI 兼容 /chat/completions</span>
                        </div>
                        <div className="ai-grid-2">
                          <label className="settings-field">
                            <span>API Base URL</span>
                            <input
                              value={aiForm.llm_base_url}
                              onChange={(e) => updateAiForm({ llm_base_url: e.target.value })}
                              placeholder="例如 https://api.deepseek.com/v1"
                            />
                          </label>
                          <label className="settings-field">
                            <span>模型名称</span>
                            <input
                              value={aiForm.llm_model}
                              onChange={(e) => updateAiForm({ llm_model: e.target.value })}
                              placeholder="例如 deepseek-chat"
                            />
                          </label>
                          <label className="settings-field ai-span-2">
                            <span>API Key</span>
                            <input
                              type="password"
                              value={llmKey}
                              onChange={(e) => setLlmKey(e.target.value)}
                              placeholder={aiSettings?.llm_api_key_set ? '已配置（留空保持不变）' : '输入 API Key'}
                            />
                          </label>
                        </div>
                        <div className="ai-tip-box">
                          <div className="ai-tip-row">
                            <strong>请求协议</strong>POST <code>{'{base_url}'}/chat/completions</code>，使用{' '}
                            <code>Authorization: Bearer API Key</code>。
                          </div>
                        </div>
                      </div>
                    ) : (
                      <div className="ai-scheme-note">未启用会议摘要：仅保留语音转写和会议纪要记录，不调用大模型。</div>
                    )}
                  </section>

                  <section className="ai-config-section">
                    <div className="ai-section-head">
                      <div>
                        <div className="ai-config-section-title">语音识别</div>
                        <div className="ai-config-section-desc">把会议发言实时转成文字，供会议纪要与摘要使用</div>
                      </div>
                      <span className={`ai-state-badge${aiSettings?.asr_ready ? ' ok' : ''}`}>
                        {aiSettings?.asr_ready
                          ? aiSettings.asr_provider === 'qwen'
                            ? '千问 3 ASR · 已就绪'
                            : '本地 SenseVoice · 已就绪'
                          : '未就绪'}
                      </span>
                    </div>
                    <div className="ai-field-label">识别方式</div>
                    <div className="ai-mode-cards" role="radiogroup" aria-label="语音识别方式">
                      <button
                        type="button"
                        role="radio"
                        aria-checked={aiForm.asr_provider !== 'qwen'}
                        className={`ai-mode-card${aiForm.asr_provider !== 'qwen' ? ' active' : ''}`}
                        onClick={() => selectAsrMode('sensevoice')}
                      >
                        <span className="ai-mode-radio" />
                        <span className="ai-mode-body">
                          <span className="ai-mode-title">本地 SenseVoice Small</span>
                          <span className="ai-mode-sub">本机离线识别 · 不消耗 API 额度</span>
                        </span>
                      </button>
                      <button
                        type="button"
                        role="radio"
                        aria-checked={aiForm.asr_provider === 'qwen'}
                        className={`ai-mode-card${aiForm.asr_provider === 'qwen' ? ' active' : ''}`}
                        onClick={() => selectAsrMode('qwen')}
                      >
                        <span className="ai-mode-radio" />
                        <span className="ai-mode-body">
                          <span className="ai-mode-title">千问 3 ASR API</span>
                          <span className="ai-mode-sub">OpenAI 兼容 /audio/transcriptions</span>
                        </span>
                      </button>
                    </div>

                    {aiForm.asr_provider !== 'qwen' ? (
                      <div className="ai-scheme">
                        <div className="ai-scheme-head">
                          <span className="ai-scheme-title">本地语音模型</span>
                          <span className="ai-scheme-sub">sherpa-onnx · SenseVoice Small · 离线运行</span>
                        </div>
                        <p className="ai-desc">
                          音频不会上传、不消耗外部 API 额度。支持中文、英文、粤语、日语、韩语，自动带标点；下载运行引擎和模型后即可使用。会议中会先做静音/环境噪声检测，只识别有人声的片段。
                        </p>
                        {asrErr && <div className="auth-error">{asrErr}</div>}
                        {!asrModels ? (
                          <div className="ai-loading-line">正在加载本地模型信息…</div>
                        ) : (
                          <div className="sensevoice-stack">
                            <div className="local-model-row">
                              <div className="local-model-info">
                                <div className="local-model-name">
                                  sherpa-onnx 运行引擎 <span className="local-model-ver">{asrModels.runtime.version}</span>
                                </div>
                                <div className="local-model-desc">本地离线推理组件（Windows x64），约 47 MB</div>
                              </div>
                              <div className="local-model-actions">
                                {asrModels.runtime.installed ? (
                                  <span className="media-chip ok">已安装</span>
                                ) : asrModels.runtime.state?.status === 'downloading' ? (
                                  <span className="download-progress">
                                    下载中 {asrModels.runtime.state.percent}%
                                    <span className="mini-progress">
                                      <span style={{ width: `${asrModels.runtime.state.percent}%` }} />
                                    </span>
                                  </span>
                                ) : asrModels.runtime.state?.status === 'error' ? (
                                  <span className="download-error" title={asrModels.runtime.state.error}>
                                    下载失败
                                  </span>
                                ) : (
                                  <span className="media-chip">未安装</span>
                                )}
                                {!asrModels.runtime.installed && asrModels.runtime.state?.status !== 'downloading' && (
                                  <button className="btn btn-primary btn-sm" onClick={() => void downloadRuntime()}>
                                    {asrModels.runtime.state?.status === 'error' ? '重试下载' : '下载引擎'}
                                  </button>
                                )}
                              </div>
                            </div>
                            {asrModels.runtime.state?.status === 'error' && asrModels.runtime.state.error && (
                              <div className="auth-error">
                                {friendlyError(new Error(asrModels.runtime.state.error), '运行组件下载失败，请稍后重试')}
                              </div>
                            )}
                            {asrModels.models.map((m) => (
                              <div key={m.id} className={`local-model-row local-model-row-model${m.active ? ' active' : ''}`}>
                                <div className="local-model-info">
                                  <div className="local-model-name">{m.name}</div>
                                  <div className="local-model-desc">{m.description}</div>
                                  {m.state?.status === 'downloading' ? (
                                    <div className="local-model-progress download-progress">
                                      <span>下载中 {m.state.percent}%</span>
                                      <span className="mini-progress">
                                        <span style={{ width: `${m.state.percent}%` }} />
                                      </span>
                                    </div>
                                  ) : (
                                    <div className="local-model-meta">
                                      {m.downloaded
                                        ? `已安装 · ${(m.size_bytes / 1024 / 1024).toFixed(1)} MB`
                                        : `未下载 · 约 ${m.size_mb} MB`}
                                    </div>
                                  )}
                                  {m.state?.status === 'error' && (
                                    <div className="local-model-error" title={friendlyError(new Error(m.state.error), '下载失败，请稍后重试')}>
                                      下载失败，请稍后重试
                                    </div>
                                  )}
                                </div>
                                <div className="local-model-actions">
                                  {!m.downloaded && m.state?.status !== 'downloading' && (
                                    <button className="btn btn-primary btn-sm" onClick={() => void downloadModel(m.id)}>
                                      {m.state?.status === 'error' ? '重试下载' : '下载模型'}
                                    </button>
                                  )}
                                  {m.downloaded && !m.active && (
                                    <button
                                      className="btn btn-primary btn-sm"
                                      disabled={!asrModels.runtime.installed}
                                      title={!asrModels.runtime.installed ? '请先下载本地语音识别运行引擎' : ''}
                                      onClick={() => void activateModel(m.id)}
                                    >
                                      设为当前
                                    </button>
                                  )}
                                  {m.downloaded && m.active && <span className="media-chip ok">当前使用中</span>}
                                  {m.downloaded && !m.active && (
                                    <button className="btn btn-ghost btn-sm danger-text" onClick={() => void deleteModel(m.id)}>
                                      删除
                                    </button>
                                  )}
                                </div>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    ) : (
                      <div className="ai-scheme">
                        <div className="ai-scheme-head">
                          <span className="ai-scheme-title">接口配置</span>
                          <span className="ai-scheme-sub">OpenAI 兼容音频转写协议</span>
                        </div>
                        <div className="ai-grid-2">
                          <label className="settings-field">
                            <span>接口地址（Base URL / 完整转写地址）</span>
                            <input
                              value={aiForm.asr_base_url}
                              onChange={(e) => updateAiForm({ asr_base_url: e.target.value })}
                              placeholder="例如 https://你的接口地址/v1"
                            />
                          </label>
                          <label className="settings-field">
                            <span>模型名称</span>
                            <input
                              value={aiForm.asr_model}
                              onChange={(e) => updateAiForm({ asr_model: e.target.value })}
                              placeholder="Qwen/Qwen3-ASR-1.7B"
                            />
                          </label>
                          <label className="settings-field ai-span-2">
                            <span>API Key</span>
                            <input
                              type="password"
                              value={asrKey}
                              onChange={(e) => setAsrKey(e.target.value)}
                              placeholder={aiSettings?.asr_api_key_set ? '已配置（留空保持不变）' : '输入千问 3 ASR 接口的 API Key'}
                            />
                          </label>
                        </div>
                        <div className="ai-tip-box">
                          <div className="ai-tip-row">
                            <strong>请求协议</strong>POST <code>{'{Base URL}'}/audio/transcriptions</code>，仅发送 multipart 字段{' '}
                            <code>file</code> + <code>model</code> 与 <code>Authorization: Bearer API Key</code>，返回{' '}
                            <code>{'{ "text": "..." }'}</code>。语言由千问 3 ASR 自动识别，不传 <code>language</code>。
                          </div>
                          <div className="ai-tip-row">
                            <strong>地址兼容</strong>Base URL 可填带 <code>/v1</code> 的地址、不带 <code>/v1</code> 的域名，或完整的{' '}
                            <code>/audio/transcriptions</code> 地址，系统会自动补全且不会重复拼接。
                          </div>
                          <div className="ai-tip-row">
                            <strong>模型 ID</strong>请填写完整值，例如 <code>Qwen/Qwen3-ASR-1.7B</code>；缺少命名空间前缀会提示模型不存在。
                          </div>
                          <div className="ai-tip-row">
                            <strong>静音过滤</strong>会议中会先在本地做静音/环境噪声检测（VAD），只有检测到人声的片段才会调用接口，避免空白和环境噪声浪费额度。
                          </div>
                        </div>
                      </div>
                    )}
                  </section>

                  {aiErr && <div className="auth-error">{aiErr}</div>}
                  {aiMsg && <div className="settings-ok-msg">{aiMsg}</div>}
                  <div className="ai-config-actions">
                    <button className="btn btn-primary" disabled={aiSaving} onClick={() => void saveAiSettings()}>
                      {aiSaving ? '保存中…' : '保存 AI 配置'}
                    </button>
                    <span className="ai-config-save-hint">修改后点击保存，立即对后续会议生效</span>
                  </div>
                </div>
              )}
            </div>
          </>
        ) : section === 'users' ? (
          <>
            <header className="chat-header">
              <div className="chat-title-wrap">
                <div className="chat-title">全部用户</div>
                <div className="chat-sub">平台全部组织用户 · 共 {overview.user_count ?? userTotal} 人</div>
              </div>
            </header>
            <div className="contacts-body">
              <div className="admin-toolbar">
                <input
                  className="directory-search"
                  value={userQuery}
                  onChange={(e) => {
                    setUserQuery(e.target.value)
                    setUserPage(1)
                  }}
                  placeholder="搜索用户名或姓名…"
                />
                <select
                  className="admin-filter-select"
                  value={userOrgFilter}
                  onChange={(e) => {
                    setUserOrgFilter(e.target.value)
                    setUserPage(1)
                  }}
                >
                  <option value="">全部组织</option>
                  {overview.orgs.map((o) => (
                    <option key={o.id} value={o.id}>
                      {o.name}
                    </option>
                  ))}
                </select>
                <span className="directory-count">
                  {userQuery.trim() || userOrgFilter ? `筛选到 ${userTotal} 人` : `共 ${userTotal} 人`}
                </span>
              </div>
              {usersError ? (
                <div className="docs-empty-note">
                  {usersError}
                  <button type="button" className="link-btn" onClick={() => void reload()}>
                    重试
                  </button>
                </div>
              ) : usersLoading ? (
                <div className="empty-small">正在加载用户…</div>
              ) : (
                <>
                  <div className="member-list">
                    {userRows.map((u) => (
                      <div className="member-row" key={u.id}>
                        <Avatar name={u.display_name} color={u.avatar_color} size={40} />
                        <div className="member-info">
                          <div className="member-name-line">
                            <span className="member-name">{u.display_name}</span>
                            {u.is_super_admin ? (
                              <span className="tag tag-super">超级管理员</span>
                            ) : (
                              u.is_platform_admin && <span className="tag tag-owner">平台管理员</span>
                            )}
                          </div>
                          <div className="member-sub">
                            @{u.username} · 注册于 {new Date(u.created_at).toLocaleDateString()}
                          </div>
                        </div>
                        <div className="admin-user-orgs">
                          {u.orgs.filter((o) => !o.is_personal).length === 0 && (
                            <span className="org-chip muted">未加入团队组织</span>
                          )}
                          {u.orgs
                            .filter((o) => !o.is_personal)
                            .map((o) => (
                              <span className="org-chip" key={o.id}>
                                {o.name} · {roleLabel(o.role)}
                              </span>
                            ))}
                        </div>
                      </div>
                    ))}
                    {userRows.length === 0 && (
                      <div className="empty-small">
                        {userQuery.trim() || userOrgFilter ? '没有符合条件的用户' : '暂无用户'}
                      </div>
                    )}
                  </div>
                  {userTotalPages > 1 && (
                    <AdminPager
                      page={userPage}
                      totalPages={userTotalPages}
                      total={userTotal}
                      onPage={setUserPage}
                    />
                  )}
                </>
              )}
            </div>
          </>
        ) : !selectedOrg ? (
          <div className="empty-state admin-loading">暂无组织，点击左侧「新建组织」开始</div>
        ) : (
          <>
            <header className="chat-header">
              <div className="chat-title-wrap">
                <div className="chat-title">
                  {selectedOrg.name}
                  <span className="tag org-type-tag">团队组织</span>
                </div>
                <div className="chat-sub">
                  {selectedOrg.member_count} 位成员 · {adminDepts.length} 个部门
                </div>
              </div>
              <div className="chat-actions">
                <button className="btn btn-ghost btn-sm" onClick={() => onSwitchOrg(selectedOrg.id)}>
                  切换到该组织
                </button>
              </div>
            </header>
            <div className="contacts-body admin-org-body">
              <div className="admin-org-layout">
                <aside className="admin-dept-panel">
                  <div className="admin-panel-head">
                    <div>
                      <div className="admin-panel-title">组织架构</div>
                      <div className="admin-panel-sub">多级部门 · 点击查看成员</div>
                    </div>
                    <button className="btn btn-primary btn-sm" onClick={() => openCreateDept(null)}>
                      ＋ 新建部门
                    </button>
                  </div>
                  {adminDeptError ? (
                    <div className="docs-empty-note">
                      {adminDeptError}
                      <button type="button" className="link-btn" onClick={() => void reload()}>
                        重试
                      </button>
                    </div>
                  ) : adminDeptLoading ? (
                    <div className="empty-small">正在加载组织架构…</div>
                  ) : (
                    <div className="admin-dept-tree">
                      <div
                        className={`admin-dept-row${adminDeptId === null ? ' active' : ''}`}
                        style={{ paddingLeft: 4 }}
                      >
                        <span className="admin-dept-twisty" />
                        <button
                          type="button"
                          className="admin-dept-name"
                          onClick={() => {
                            setAdminDeptId(null)
                            setOrgPage(1)
                          }}
                        >
                          <span className="admin-dept-icon">👥</span>
                          <span className="admin-dept-text">全部成员</span>
                          <span className="admin-dept-count">{selectedOrg.member_count}</span>
                        </button>
                      </div>
                      {(adminChildrenMap.get(null) || []).map((d) => renderAdminDept(d, 0))}
                      {adminDepts.length === 0 && (
                        <div className="admin-dept-empty">
                          还没有部门，点击「新建部门」创建根部门，再逐级添加子部门。
                        </div>
                      )}
                    </div>
                  )}
                </aside>

                <section className="admin-org-members">
                  <div className="admin-members-head">
                    <div>
                      <div className="admin-members-title">
                        {adminSelectedDept ? adminSelectedDept.name : '全部成员'}
                      </div>
                      <div className="admin-members-sub">
                        {adminDeptId
                          ? adminDeptPathMap.get(adminDeptId) || adminSelectedDept?.name
                          : '该组织全部成员'}{' '}
                        · 共 {orgTotal} 人
                      </div>
                    </div>
                    {adminSelectedDept && (
                      <div className="admin-members-actions">
                        <button className="btn btn-ghost btn-sm" onClick={() => openCreateDept(adminSelectedDept.id)}>
                          新建子部门
                        </button>
                        <button className="btn btn-ghost btn-sm" onClick={() => openEditDept(adminSelectedDept)}>
                          编辑部门
                        </button>
                        <button
                          className="btn btn-ghost btn-sm danger-text"
                          onClick={() => void deleteAdminDept(selectedOrg.id, adminSelectedDept)}
                        >
                          删除部门
                        </button>
                      </div>
                    )}
                  </div>
                  <form className="add-member-form admin-add-member-form" onSubmit={addMember}>
                    <span className="add-member-label">按用户名添加</span>
                    <input
                      value={adminAddUsername}
                      onChange={(e) => setAdminAddUsername(e.target.value)}
                      placeholder="输入对方用户名（需已注册）"
                    />
                    <select value={adminAddRole} onChange={(e) => setAdminAddRole(e.target.value)}>
                      <option value="member">成员</option>
                      <option value="admin">管理员</option>
                    </select>
                    <button className="btn btn-primary btn-sm" disabled={busy || !adminAddUsername.trim()}>
                      添加成员
                    </button>
                  </form>
                  <div className="directory-toolbar">
                    <input
                      className="directory-search"
                      value={orgQuery}
                      onChange={(e) => {
                        setOrgQuery(e.target.value)
                        setOrgPage(1)
                      }}
                      placeholder={
                        adminSelectedDept
                          ? `搜索「${adminSelectedDept.name}」成员姓名或用户名…`
                          : '搜索组织内成员姓名或用户名…'
                      }
                    />
                    <span className="directory-count">
                      {orgQuery.trim() ? `找到 ${orgTotal} 人` : `共 ${orgTotal} 人`}
                    </span>
                  </div>
                  {orgMembersError ? (
                    <div className="docs-empty-note">
                      {orgMembersError}
                      <button type="button" className="link-btn" onClick={() => void reload()}>
                        重试
                      </button>
                    </div>
                  ) : orgMembersLoading ? (
                    <div className="empty-small">正在加载成员…</div>
                  ) : (
                    <>
                      <div className="member-list">
                        {orgRows.map((u) => {
                          const role = u.orgs.find((o) => o.id === selectedOrg.id)?.role || 'member'
                          const inDept = !!adminDeptId && (u.department_ids || []).includes(adminDeptId)
                          const deptPaths = (u.department_ids || [])
                            .map((id) => adminDeptPathMap.get(id) || '')
                            .filter(Boolean)
                          return (
                            <div className="member-row" key={u.id}>
                              <Avatar name={u.display_name} color={u.avatar_color} size={40} />
                              <div className="member-info">
                                <div className="member-name-line">
                                  <span className="member-name">{u.display_name}</span>
                                  {role === 'owner' && <span className="tag tag-owner">所有者</span>}
                                  {role === 'admin' && <span className="tag tag-admin">管理员</span>}
                                  {u.is_super_admin ? (
                                    <span className="tag tag-super">超级管理员</span>
                                  ) : (
                                    u.is_platform_admin && <span className="tag tag-platform">平台管理员</span>
                                  )}
                                </div>
                                <div className="member-sub">
                                  @{u.username}
                                  {deptPaths.length > 0 ? ` · ${deptPaths.join(' / ')}` : ' · 未分配部门'}
                                </div>
                              </div>
                              <div className="member-actions">
                                {adminDeptId && (
                                  <button
                                    className="btn btn-ghost btn-sm"
                                    onClick={() => void toggleDeptMember(u.id, inDept)}
                                  >
                                    {inDept ? '移出本部门' : '加入本部门'}
                                  </button>
                                )}
                                {role !== 'owner' && (
                                  <>
                                    <select
                                      className="role-select"
                                      value={role}
                                      onChange={(e) => void changeRole(selectedOrg.id, u.id, e.target.value)}
                                    >
                                      <option value="member">成员</option>
                                      <option value="admin">管理员</option>
                                    </select>
                                    <button
                                      className="btn btn-ghost btn-sm danger-text"
                                      onClick={() => void removeMember(selectedOrg, u)}
                                    >
                                      移出组织
                                    </button>
                                  </>
                                )}
                              </div>
                            </div>
                          )
                        })}
                        {orgRows.length === 0 && (
                          <div className="empty-small">
                            {orgQuery.trim()
                              ? '没有匹配的成员'
                              : adminDeptId
                                ? '该部门暂无成员'
                                : '该组织暂无成员'}
                          </div>
                        )}
                      </div>
                      {orgTotalPages > 1 && (
                        <AdminPager
                          page={orgPage}
                          totalPages={orgTotalPages}
                          total={orgTotal}
                          onPage={setOrgPage}
                        />
                      )}
                    </>
                  )}
                </section>
              </div>
            </div>
          </>
        )}
      </section>

      {deptModal && (
        <DepartmentModal
          title={deptModal.mode === 'create' ? '新建部门' : '编辑部门'}
          departments={adminDepts}
          initialName={deptModal.mode === 'edit' ? deptModal.dept.name : ''}
          initialParentId={deptModal.mode === 'create' ? deptModal.parentId : deptModal.dept.parent_id || null}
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

function AdminPager({
  page,
  totalPages,
  total,
  onPage,
}: {
  page: number
  totalPages: number
  total: number
  onPage: (page: number) => void
}) {
  return (
    <div className="pager-bar">
      <span className="pager-info">
        第 {page} / {totalPages} 页 · 共 {total} 人
      </span>
      <div className="pager-actions">
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          disabled={page <= 1}
          onClick={() => onPage(Math.max(1, page - 1))}
        >
          上一页
        </button>
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          disabled={page >= totalPages}
          onClick={() => onPage(Math.min(totalPages, page + 1))}
        >
          下一页
        </button>
      </div>
    </div>
  )
}
