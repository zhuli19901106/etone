import { friendlyError } from './errors'
import { useEffect, useState } from 'react'
import { api } from './api'
import type { Department, OrgMember } from './types'
import { Avatar } from './components/Avatar'
import { StatusBadge } from './StatusBadge'

interface Props {
  member: OrgMember
  members: OrgMember[]
  departments: Department[]
  orgName: string
  currentUserId: string
  canManage: boolean
  onClose: () => void
  onMessage?: () => void
  onVoiceCall?: () => void
  onVideoCall?: () => void
  onSaved: () => Promise<void> | void
  notify: (msg: string) => void
  elevated?: boolean
}

const EMPLOYMENT_TYPES = ['正式', '试用', '实习', '外包', '顾问']

function roleLabel(role: string) {
  return role === 'owner' ? '所有者' : role === 'admin' ? '管理员' : '成员'
}

export function ProfileCard({ member, members, departments, orgName, currentUserId, canManage, onClose, onMessage, onVoiceCall, onVideoCall, onSaved, notify, elevated }: Props) {
  const isSelf = member.id === currentUserId
  const canEditAll = canManage
  const canEdit = canEditAll || isSelf

  const [editing, setEditing] = useState(false)
  const [saving, setSaving] = useState(false)
  const [title, setTitle] = useState(member.title || '')
  const [employeeNo, setEmployeeNo] = useState(member.employee_no || '')
  const [employmentType, setEmploymentType] = useState(member.employment_type || '')
  const [workEmail, setWorkEmail] = useState(member.work_email || '')
  const [phone, setPhone] = useState(member.phone || '')
  const [signature, setSignature] = useState(member.signature || '')
  const [managerId, setManagerId] = useState(member.manager_id || '')

  useEffect(() => {
    setEditing(false)
  }, [member.id])

  function startEdit() {
    setTitle(member.title || '')
    setEmployeeNo(member.employee_no || '')
    setEmploymentType(member.employment_type || '')
    setWorkEmail(member.work_email || '')
    setPhone(member.phone || '')
    setSignature(member.signature || '')
    setManagerId(member.manager_id || '')
    setEditing(true)
  }

  const manager = member.manager_id ? members.find((m) => m.id === member.manager_id) : null
  const deptNames = departments.filter((d) => (member.department_ids || []).includes(d.id)).map((d) => d.name)

  async function save() {
    if (saving) return
    setSaving(true)
    try {
      if (canEditAll) {
        await api.updateMemberProfile(member.id, {
          title,
          employee_no: employeeNo,
          employment_type: employmentType,
          work_email: workEmail,
          phone,
          signature,
          manager_id: managerId,
        })
      } else {
        await api.updateMyProfile({ phone, signature })
      }
      await onSaved()
      notify('资料已更新')
      setEditing(false)
    } catch (err) {
      notify(friendlyError(err, '保存失败'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className={`modal-backdrop${elevated ? ' modal-elevated' : ''}`} onClick={onClose}>
      <div className="profile-card" onClick={(e) => e.stopPropagation()}>
        <div className="profile-banner">
          <button className="profile-close" title="关闭" onClick={onClose}>
            ×
          </button>
        </div>
        <div className="profile-body">
          <div className="profile-avatar-wrap">
            <Avatar name={member.display_name} color={member.avatar_color} size={76} />
          </div>
          <div className="profile-name-row">
            <div className="profile-name-wrap">
              <div className="profile-name-line">
                <div className="profile-name">{member.display_name}</div>
                <StatusBadge status={member.status} className="profile-name-status" />
              </div>
              <div className="profile-username">@{member.username}</div>
            </div>
            <div className="profile-tags">
              {member.is_super_admin ? (
                <span className="tag tag-super">超级管理员</span>
              ) : (
                member.is_platform_admin && <span className="tag tag-platform">平台管理员</span>
              )}
              <span className="tag tag-dept">{roleLabel(member.role)}</span>
            </div>
          </div>

          {!editing && (
            <div className={`profile-signature${member.signature ? '' : ' empty'}`}>
              {member.signature || '还没有填写个性签名'}
            </div>
          )}

          {editing ? (
            <>
              <div className="profile-edit-form">
                {canEditAll ? (
                  <>
                    <label>
                      <span>职位</span>
                      <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="例如：高级工程师" maxLength={32} />
                    </label>
                    <label>
                      <span>人员类型</span>
                      <select value={employmentType} onChange={(e) => setEmploymentType(e.target.value)}>
                        <option value="">未设置</option>
                        {EMPLOYMENT_TYPES.map((t) => (
                          <option key={t} value={t}>
                            {t}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      <span>工号</span>
                      <input value={employeeNo} onChange={(e) => setEmployeeNo(e.target.value)} placeholder="例如：E001" maxLength={32} />
                    </label>
                    <label>
                      <span>企业邮箱</span>
                      <input value={workEmail} onChange={(e) => setWorkEmail(e.target.value)} placeholder="name@company.com" />
                    </label>
                    <label>
                      <span>手机号</span>
                      <input value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="联系电话" maxLength={32} />
                    </label>
                    <label>
                      <span>直属上级</span>
                      <select value={managerId} onChange={(e) => setManagerId(e.target.value)}>
                        <option value="">未设置</option>
                        {members
                          .filter((m) => m.id !== member.id)
                          .map((m) => (
                            <option key={m.id} value={m.id}>
                              {m.display_name} (@{m.username})
                            </option>
                          ))}
                      </select>
                    </label>
                    <label className="wide">
                      <span>个性签名</span>
                      <input value={signature} onChange={(e) => setSignature(e.target.value)} placeholder="写一句签名" maxLength={100} />
                    </label>
                  </>
                ) : (
                  <>
                    <label className="wide">
                      <span>手机号</span>
                      <input value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="联系电话" maxLength={32} />
                    </label>
                    <label className="wide">
                      <span>个性签名</span>
                      <input value={signature} onChange={(e) => setSignature(e.target.value)} placeholder="写一句签名" maxLength={100} />
                    </label>
                  </>
                )}
              </div>
              <div className="profile-edit-actions">
                <button className="btn btn-ghost" onClick={() => setEditing(false)}>
                  取消
                </button>
                <button className="btn btn-primary" disabled={saving} onClick={save}>
                  {saving ? '保存中…' : '保存'}
                </button>
              </div>
            </>
          ) : (
            <>
              <div className="profile-actions">
                {onMessage && (
                  <button className="btn profile-msg-btn" onClick={onMessage}>
                    💬 消息
                  </button>
                )}
                {onVoiceCall && (
                  <button className="btn btn-ghost btn-sm" onClick={onVoiceCall}>
                    📞 语音通话
                  </button>
                )}
                {onVideoCall && (
                  <button className="btn btn-ghost btn-sm" onClick={onVideoCall}>
                    🎥 视频通话
                  </button>
                )}
                {canEdit && (
                  <button className="btn btn-ghost btn-sm" onClick={startEdit}>
                    编辑资料
                  </button>
                )}
              </div>
              <div className="profile-fields">
                <div className="profile-field">
                  <span className="pf-label">组织</span>
                  <span className="pf-value">{orgName}</span>
                </div>
                <div className="profile-field">
                  <span className="pf-label">部门</span>
                  <span className="pf-value">{deptNames.length ? deptNames.join('、') : '未分配'}</span>
                </div>
                <div className="profile-field">
                  <span className="pf-label">职位</span>
                  <span className="pf-value">{member.title || '未设置'}</span>
                </div>
                <div className="profile-field">
                  <span className="pf-label">直属上级</span>
                  <span className="pf-value">{manager ? manager.display_name : '未设置'}</span>
                </div>
                <div className="profile-field">
                  <span className="pf-label">企业邮箱</span>
                  <span className="pf-value">{member.work_email || '未设置'}</span>
                </div>
                <div className="profile-field">
                  <span className="pf-label">手机号</span>
                  <span className="pf-value">{member.phone || '未设置'}</span>
                </div>
                <div className="profile-field">
                  <span className="pf-label">工号</span>
                  <span className="pf-value">{member.employee_no || '未设置'}</span>
                </div>
                <div className="profile-field">
                  <span className="pf-label">人员类型</span>
                  <span className="pf-value">{member.employment_type || '未设置'}</span>
                </div>
                <div className="profile-field">
                  <span className="pf-label">组织角色</span>
                  <span className="pf-value">{roleLabel(member.role)}</span>
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
