import { getStoredValue, removeStoredValue, setStoredValue } from './storage'
import { friendlyError } from './errors'
import type {
  AdminOverview,
  AISettings,
  AISettingsInput,
  ASRModelsStatus,
  AdminUser,
  CalendarEvent,
  CalendarEventInput,
  Conversation,
  Department,
  DocNode,
  DocNodeDetail,
  DocNodeSummary,
  DocOrgPermission,
  DocPermission,
  DocPermissionsResponse,
  DocSpace,
  DocSpaceMember,
  DocSpaceTree,
  DocsOverview,
  FileMeta,
  GlobalSearchResponse,
  GlobalSearchSection,
  GlobalSearchType,
  Meeting,
  MeetingInviteInfo,
  MeetingMinutes,
  MeetingTodoDraft,
  MeetingTodoDraftsResponse,
  Message,
  MessageReaction,
  Org,
  OrgDirectoryResponse,
  OrgInvite,
  OrgMember,
  OrgProfileInput,
  PaginatedAdminUsers,
  Todo,
  TodoInput,
  User,
  UserStatus,
} from './types'

const TOKEN_KEY = 'etone_token'

export function getStoredToken(): string | null {
  return getStoredValue(TOKEN_KEY)
}

export function storeToken(token: string | null) {
  if (token) setStoredValue(TOKEN_KEY, token)
  else removeStoredValue(TOKEN_KEY)
}

let orgHeader = ''

export function setApiOrg(id: string) {
  orgHeader = id
}

export class ApiError extends Error {
  status: number
  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

function httpErrorMessage(status: number, serverMessage?: string): string {
  if (status === 401) return '登录已失效，请重新登录'
  if (status === 413) return '文件过大，超过上传限制'
  const msg = (serverMessage || '').trim()
  if (msg && /[\u4e00-\u9fff]/.test(msg)) {
    const safe = friendlyError(new Error(msg), '')
    if (safe) return safe
  }
  if (status === 403) return '没有权限执行此操作'
  if (status === 404) return '内容不存在或已被删除'
  if (status === 409) return '当前状态已发生变化，请刷新后重试'
  if (status === 429) return '操作过于频繁，请稍后重试'
  if (status >= 500) return '服务暂时不可用，请稍后重试'
  return '请求未成功，请稍后重试'
}

function parseJson(text: string): any {
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = {}
  const token = getStoredToken()
  if (token) headers['Authorization'] = `Bearer ${token}`
  if (orgHeader) headers['X-Org-Id'] = orgHeader
  let payload: BodyInit | undefined
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json'
    payload = JSON.stringify(body)
  }
  let res: Response
  try {
    res = await fetch(path, { method, headers, body: payload })
  } catch (err) {
    throw new ApiError(friendlyError(err, '网络连接异常，请检查网络后重试'), 0)
  }
  let text = ''
  try {
    text = await res.text()
  } catch (err) {
    throw new ApiError(friendlyError(err, '网络连接异常，请检查网络后重试'), 0)
  }
  const data = parseJson(text)
  if (!res.ok) {
    if (res.status === 401 && !path.startsWith('/api/auth/')) {
      try {
        window.dispatchEvent(new Event('etone:unauthorized'))
      } catch {
        // ignore
      }
    }
    throw new ApiError(httpErrorMessage(res.status, data && typeof data.error === 'string' ? data.error : ''), res.status)
  }
  if (text && data === null) {
    throw new ApiError('服务返回异常，请稍后重试', res.status)
  }
  return data as T
}

export interface AuthResult {
  token: string
  user: User
  orgs: Org[]
}

export const api = {
  register: (username: string, password: string, display_name: string) =>
    request<AuthResult>('POST', '/api/auth/register', { username, password, display_name }),
  login: (username: string, password: string) =>
    request<AuthResult>('POST', '/api/auth/login', { username, password }),
  me: () => request<{ user: User; orgs: Org[] }>('GET', '/api/me'),
  createOrg: (name: string) => request<Org>('POST', '/api/orgs', { name }),
  getOrg: () => request<Org>('GET', '/api/org'),
  listMembers: () => request<OrgMember[]>('GET', '/api/org/members'),
  orgDirectory: (params: { q?: string; department_id?: string; page?: number; page_size?: number } = {}) => {
    const sp = new URLSearchParams()
    if (params.q?.trim()) sp.set('q', params.q.trim())
    if (params.department_id) sp.set('department_id', params.department_id)
    if (params.page) sp.set('page', String(params.page))
    if (params.page_size) sp.set('page_size', String(params.page_size))
    const qs = sp.toString()
    return request<OrgDirectoryResponse>('GET', `/api/org/directory${qs ? `?${qs}` : ''}`)
  },
  addMember: (username: string, role = 'member') => request<OrgMember>('POST', '/api/org/members', { username, role }),
  removeMember: (id: string) => request<{ ok: boolean }>('DELETE', `/api/org/members/${id}`),
  updateMemberRole: (id: string, role: string) => request<{ ok: boolean }>('PATCH', `/api/org/members/${id}`, { role }),
  updateMemberProfile: (id: string, data: OrgProfileInput) =>
    request<{ ok: boolean }>('PATCH', `/api/org/members/${id}/profile`, data),
  updateMyProfile: (data: { phone: string; signature: string }) =>
    request<{ ok: boolean }>('PATCH', '/api/me/profile', data),
  updateMyStatus: (data: { emoji: string; text: string; expires_at: string | null }) =>
    request<{ ok: boolean; user: User; status: UserStatus | null }>('PUT', '/api/me/status', data),
  changePassword: (old_password: string, new_password: string) =>
    request<{ ok: boolean }>('POST', '/api/me/password', { old_password, new_password }),
  updateDepartment: (id: string, data: { name?: string; parent_id?: string | null; leader_id?: string | null }) =>
    request<{ ok: boolean }>('PATCH', `/api/org/departments/${id}`, data),
  listInvites: () => request<OrgInvite[]>('GET', '/api/org/invites'),
  createInvite: (max_uses = 0, expires_in_hours = 0) =>
    request<OrgInvite>('POST', '/api/org/invites', { max_uses, expires_in_hours }),
  revokeInvite: (id: string) => request<{ ok: boolean }>('DELETE', `/api/org/invites/${id}`),
  redeemInvite: (code: string) =>
    request<{ org: Org; already_member: boolean }>('POST', '/api/invites/redeem', { code }),
  adminOverview: () => request<AdminOverview>('GET', '/api/admin/overview'),
  adminUsers: (params: {
    q?: string
    org_id?: string
    department_id?: string
    page?: number
    page_size?: number
  } = {}) => {
    const sp = new URLSearchParams()
    if (params.q?.trim()) sp.set('q', params.q.trim())
    if (params.org_id) sp.set('org_id', params.org_id)
    if (params.department_id) sp.set('department_id', params.department_id)
    if (params.page) sp.set('page', String(params.page))
    if (params.page_size) sp.set('page_size', String(params.page_size))
    const qs = sp.toString()
    return request<PaginatedAdminUsers>('GET', `/api/admin/users${qs ? `?${qs}` : ''}`)
  },
  adminAddMember: (orgId: string, username: string, role: string) =>
    request<{ ok: boolean }>('POST', `/api/admin/orgs/${orgId}/members`, { username, role }),
  adminUpdateRole: (orgId: string, userId: string, role: string) =>
    request<{ ok: boolean }>('PATCH', `/api/admin/orgs/${orgId}/members/${userId}`, { role }),
  adminRemoveMember: (orgId: string, userId: string) =>
    request<{ ok: boolean }>('DELETE', `/api/admin/orgs/${orgId}/members/${userId}`),
  adminListDepartments: (orgId: string) =>
    request<Department[]>('GET', `/api/admin/orgs/${orgId}/departments`),
  adminCreateDepartment: (orgId: string, name: string, parentId: string | null) =>
    request<Department>('POST', `/api/admin/orgs/${orgId}/departments`, { name, parent_id: parentId }),
  adminUpdateDepartment: (
    orgId: string,
    deptId: string,
    data: { name?: string; parent_id?: string | null; leader_id?: string | null },
  ) => request<{ ok: boolean }>('PATCH', `/api/admin/orgs/${orgId}/departments/${deptId}`, data),
  adminDeleteDepartment: (orgId: string, deptId: string) =>
    request<{ ok: boolean }>('DELETE', `/api/admin/orgs/${orgId}/departments/${deptId}`),
  adminAddDeptMember: (orgId: string, deptId: string, userId: string) =>
    request<{ ok: boolean }>('POST', `/api/admin/orgs/${orgId}/departments/${deptId}/members`, { user_id: userId }),
  adminRemoveDeptMember: (orgId: string, deptId: string, userId: string) =>
    request<{ ok: boolean }>('DELETE', `/api/admin/orgs/${orgId}/departments/${deptId}/members/${userId}`),
  listDepartments: () => request<Department[]>('GET', '/api/org/departments'),
  createDepartment: (name: string, parent_id: string | null) =>
    request<Department>('POST', '/api/org/departments', { name, parent_id }),
  deleteDepartment: (id: string) => request<{ ok: boolean }>('DELETE', `/api/org/departments/${id}`),
  addDeptMember: (deptId: string, userId: string) =>
    request<{ ok: boolean }>('POST', `/api/org/departments/${deptId}/members`, { user_id: userId }),
  removeDeptMember: (deptId: string, userId: string) =>
    request<{ ok: boolean }>('DELETE', `/api/org/departments/${deptId}/members/${userId}`),
  online: () => request<{ user_ids: string[] }>('GET', '/api/org/online'),
  globalSearch: (q: string, limit = 5) =>
    request<GlobalSearchResponse>('GET', `/api/search?q=${encodeURIComponent(q)}&limit=${limit}`),
  globalSearchMore: <T = unknown>(q: string, type: GlobalSearchType, offset: number, limit = 5) =>
    request<GlobalSearchSection<T>>(
      'GET',
      `/api/search?q=${encodeURIComponent(q)}&type=${type}&offset=${offset}&limit=${limit}`,
    ),
  listConversations: () => request<Conversation[]>('GET', '/api/conversations'),
  getConversation: (id: string) => request<Conversation>('GET', `/api/conversations/${id}`),
  directConversation: (userId: string) =>
    request<Conversation>('POST', '/api/conversations/direct', { user_id: userId }),
  groupConversation: (name: string, memberIds: string[]) =>
    request<Conversation>('POST', '/api/conversations/group', { name, member_ids: memberIds }),
  listMessages: (convId: string, before?: number) =>
    request<Message[]>('GET', `/api/conversations/${convId}/messages${before ? `?before=${before}` : ''}`),
  listMessagesAround: (convId: string, seq: number) =>
    request<Message[]>('GET', `/api/conversations/${convId}/messages?around=${seq}`),
  searchMessages: (convId: string, q: string, kind?: string) =>
    request<Message[]>(
      'GET',
      `/api/conversations/${convId}/search?q=${encodeURIComponent(q)}${kind ? `&kind=${encodeURIComponent(kind)}` : ''}`,
    ),
  addConversationMembers: (convId: string, userIds: string[], name?: string) =>
    request<Conversation>('POST', `/api/conversations/${convId}/members`, { user_ids: userIds, name: name || '' }),
  renameConversation: (convId: string, name: string) =>
    request<Conversation>('PATCH', `/api/conversations/${convId}`, { name }),
  updateConversationSettings: (
    convId: string,
    data: { muted?: boolean; pinned?: boolean; clear_history?: boolean },
  ) => request<{ ok: boolean }>('PATCH', `/api/conversations/${convId}/settings`, data),
  leaveConversation: (convId: string) =>
    request<{ ok: boolean }>('POST', `/api/conversations/${convId}/leave`, {}),
  sendMessage: (convId: string, body: { kind: string; text?: string; file_id?: string }) =>
    request<Message>('POST', `/api/conversations/${convId}/messages`, body),
  markRead: (convId: string, seq: number) =>
    request<{ last_read_seq: number }>('POST', `/api/conversations/${convId}/read`, { seq }),
  toggleMessageReaction: (messageId: string, emoji: string) =>
    request<{ conversation_id: string; message_id: string; reactions: MessageReaction[] }>(
      'POST',
      `/api/messages/${messageId}/reactions`,
      { emoji },
    ),
  getMeeting: (id: string) => request<Meeting>('GET', `/api/meetings/${id}`),
  createMeeting: (
    conversation_id: string,
    media: 'audio' | 'video' = 'video',
    title?: string,
    direct_call = false,
  ) =>
    request<Meeting>('POST', '/api/meetings', { conversation_id, media, title: title || '', direct_call }),
  inviteMeetingMembers: (meetingId: string, userIds: string[]) =>
    request<{ invites: MeetingInviteInfo[] }>('POST', `/api/meetings/${meetingId}/invite`, { user_ids: userIds }),
  joinMeeting: (id: string) => request<Meeting>('POST', `/api/meetings/${id}/join`, {}),
  leaveMeeting: (id: string) => request<{ ok: boolean }>('POST', `/api/meetings/${id}/leave`, {}),
  endMeeting: (id: string) => request<Meeting>('POST', `/api/meetings/${id}/end`, {}),
  getMeetingMinutes: (id: string) => request<MeetingMinutes>('GET', `/api/meetings/${id}/minutes`),
  generateMeetingSummary: (id: string) => request<{ ok: boolean }>('POST', `/api/meetings/${id}/summary`, {}),
  listMyMeetingInvites: () => request<MeetingInviteInfo[]>('GET', '/api/me/meeting-invites'),
  getMeetingTodoDrafts: (meetingId: string) => request<MeetingTodoDraftsResponse>('GET', `/api/meetings/${meetingId}/todo-drafts`),
  extractMeetingTodoDrafts: (meetingId: string) => request<{ ok: boolean }>('POST', `/api/meetings/${meetingId}/todo-drafts/extract`, {}),
  updateMeetingTodoDraft: (
    meetingId: string,
    draftId: string,
    data: {
      title: string
      description: string
      location: string
      assignee_id: string
      start_at: string
      end_at: string
      all_day: boolean
      include_calendar: boolean
    },
  ) => request<MeetingTodoDraft>('PATCH', `/api/meetings/${meetingId}/todo-drafts/${draftId}`, data),
  deleteMeetingTodoDraft: (meetingId: string, draftId: string) =>
    request<{ ok: boolean }>('DELETE', `/api/meetings/${meetingId}/todo-drafts/${draftId}`),
  confirmMeetingTodoDrafts: (meetingId: string, ids: string[]) =>
    request<{ ok: boolean; confirmed: number; todo_ids: string[]; event_ids: string[] }>(
      'POST',
      `/api/meetings/${meetingId}/todo-drafts/confirm`,
      { ids },
    ),
  acceptMeetingInvite: (inviteId: string) =>
    request<Meeting>('POST', `/api/meeting-invites/${inviteId}/accept`, {}),
  rejectMeetingInvite: (inviteId: string) =>
    request<{ ok: boolean }>('POST', `/api/meeting-invites/${inviteId}/reject`, {}),
  uploadMeetingAudio: async (meetingId: string, blob: Blob, startedAt: string, endedAt: string) => {
    const fd = new FormData()
    const isWav = (blob.type || '').includes('wav')
    fd.append('audio', blob, isWav ? 'audio.wav' : 'audio.webm')
    fd.append('started_at', startedAt)
    fd.append('ended_at', endedAt)
    const headers: Record<string, string> = {}
    const token = getStoredToken()
    if (token) headers.Authorization = `Bearer ${token}`
    if (orgHeader) headers['X-Org-Id'] = orgHeader
    let res: Response
    try {
      res = await fetch(`/api/meetings/${meetingId}/audio`, { method: 'POST', headers, body: fd })
    } catch (err) {
      throw new ApiError(friendlyError(err, '网络连接异常，音频上传失败'), 0)
    }
    let text = ''
    try {
      text = await res.text()
    } catch {
      text = ''
    }
    const data = parseJson(text)
    if (!res.ok) throw new ApiError(httpErrorMessage(res.status, data && typeof data.error === 'string' ? data.error : ''), res.status)
    return data
  },
  getAiSettings: () => request<AISettings>('GET', '/api/admin/settings/ai'),
  saveAiSettings: (data: AISettingsInput) => request<AISettings>('PUT', '/api/admin/settings/ai', data),
  getAsrModels: () => request<ASRModelsStatus>('GET', '/api/admin/asr/models'),
  downloadAsrRuntime: () => request<{ ok: boolean }>('POST', '/api/admin/asr/runtime/download', {}),
  downloadAsrModel: (id: string) => request<{ ok: boolean }>('POST', `/api/admin/asr/models/${id}/download`, {}),
  activateAsrModel: (id: string) => request<AISettings>('POST', `/api/admin/asr/models/${id}/activate`, {}),
  deleteAsrModel: (id: string) => request<{ ok: boolean }>('DELETE', `/api/admin/asr/models/${id}`),
  listCalendarEvents: (start: string, end: string) =>
    request<CalendarEvent[]>('GET', `/api/calendar/events?start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}`),
  createCalendarEvent: (data: CalendarEventInput) => request<CalendarEvent>('POST', '/api/calendar/events', data),
  updateCalendarEvent: (id: string, data: CalendarEventInput) =>
    request<CalendarEvent>('PATCH', `/api/calendar/events/${id}`, data),
  deleteCalendarEvent: (id: string) => request<{ ok: boolean }>('DELETE', `/api/calendar/events/${id}`),
  listTodos: () => request<Todo[]>('GET', '/api/todos'),
  createTodo: (data: TodoInput) => request<Todo>('POST', '/api/todos', data),
  updateTodo: (id: string, data: Partial<TodoInput> & { status?: string }) =>
    request<Todo>('PATCH', `/api/todos/${id}`, data),
  deleteTodo: (id: string) => request<{ ok: boolean }>('DELETE', `/api/todos/${id}`),
  docsOverview: () => request<DocsOverview>('GET', '/api/docs/overview'),
  createDocSpace: (name: string, description = '') =>
    request<DocSpace>('POST', '/api/docs/spaces', { name, description }),
  updateDocSpace: (id: string, data: { name: string; description: string }) =>
    request<{ ok: boolean }>('PATCH', `/api/docs/spaces/${id}`, data),
  deleteDocSpace: (id: string) => request<{ ok: boolean }>('DELETE', `/api/docs/spaces/${id}`),
  getDocSpaceTree: (id: string) => request<DocSpaceTree>('GET', `/api/docs/spaces/${id}/tree`),
  listDocSpaceMembers: (id: string) => request<DocSpaceMember[]>('GET', `/api/docs/spaces/${id}/members`),
  addDocSpaceMember: (id: string, userId: string, role: string) =>
    request<{ ok: boolean }>('POST', `/api/docs/spaces/${id}/members`, { user_id: userId, role }),
  updateDocSpaceMember: (id: string, userId: string, role: string) =>
    request<{ ok: boolean }>('PATCH', `/api/docs/spaces/${id}/members/${userId}`, { role }),
  removeDocSpaceMember: (id: string, userId: string) =>
    request<{ ok: boolean }>('DELETE', `/api/docs/spaces/${id}/members/${userId}`),
  createDocNode: (spaceId: string, data: { type: 'folder' | 'doc' | 'sheet'; parent_id?: string | null; title: string; content?: string }) =>
    request<DocNode>('POST', `/api/docs/spaces/${spaceId}/nodes`, data),
  getDocNode: (id: string) => request<DocNodeDetail>('GET', `/api/docs/nodes/${id}`),
  updateDocNode: (id: string, data: { title?: string; content?: string }) =>
    request<DocNode>('PATCH', `/api/docs/nodes/${id}`, data),
  deleteDocNode: (id: string) => request<{ ok: boolean }>('DELETE', `/api/docs/nodes/${id}`),
  moveDocNode: (id: string, parentId: string | null) =>
    request<DocNode>('PATCH', `/api/docs/nodes/${id}/move`, { parent_id: parentId }),
  copyDocNode: (id: string, parentId?: string | null) =>
    request<DocNode>('POST', `/api/docs/nodes/${id}/copy`, { parent_id: parentId ?? null }),
  docDownloadUrl: (id: string) =>
    `/api/docs/nodes/${id}/download?token=${encodeURIComponent(getStoredToken() || '')}&org=${encodeURIComponent(orgHeader)}`,
  exportDocNode: async (id: string, format: 'md' | 'docx' | 'pdf' | 'csv'): Promise<Blob> => {
    const headers: Record<string, string> = {}
    const token = getStoredToken()
    if (token) headers['Authorization'] = `Bearer ${token}`
    if (orgHeader) headers['X-Org-Id'] = orgHeader
    let res: Response
    try {
      res = await fetch(`/api/docs/nodes/${id}/export?format=${encodeURIComponent(format)}`, { headers })
    } catch (err) {
      throw new ApiError(friendlyError(err, '网络连接异常，导出失败，请检查网络后重试'), 0)
    }
    if (!res.ok) {
      let data: any = null
      try {
        data = parseJson(await res.text())
      } catch {
        data = null
      }
      if (res.status === 401) {
        try {
          window.dispatchEvent(new Event('etone:unauthorized'))
        } catch {
          // ignore
        }
      }
      throw new ApiError(httpErrorMessage(res.status, data && typeof data.error === 'string' ? data.error : ''), res.status)
    }
    try {
      return await res.blob()
    } catch (err) {
      throw new ApiError(friendlyError(err, '导出失败，请稍后重试'), 0)
    }
  },
  getDocNodePermissions: (id: string) => request<DocPermissionsResponse>('GET', `/api/docs/nodes/${id}/permissions`),
  setDocNodePermission: (id: string, userId: string, role: string) =>
    request<{ ok: boolean; permissions: DocPermission[] }>('PUT', `/api/docs/nodes/${id}/permissions`, { user_id: userId, role }),
  deleteDocNodePermission: (id: string, userId: string) =>
    request<{ ok: boolean }>('DELETE', `/api/docs/nodes/${id}/permissions/${userId}`),
  setDocNodeOrgPermission: (id: string, departmentId: string, role: string) =>
    request<{ ok: boolean; org_permissions: DocOrgPermission[] }>('PUT', `/api/docs/nodes/${id}/org-permissions`, {
      department_id: departmentId,
      role,
    }),
  deleteDocNodeOrgPermission: (id: string, departmentId: string) =>
    request<{ ok: boolean }>('DELETE', `/api/docs/nodes/${id}/org-permissions/${departmentId}`),
  listDocSpaceOrgPermissions: (id: string) => request<DocOrgPermission[]>('GET', `/api/docs/spaces/${id}/org-permissions`),
  setDocSpaceOrgPermission: (id: string, departmentId: string, role: string) =>
    request<{ ok: boolean; org_permissions: DocOrgPermission[] }>('PUT', `/api/docs/spaces/${id}/org-permissions`, {
      department_id: departmentId,
      role,
    }),
  deleteDocSpaceOrgPermission: (id: string, departmentId: string) =>
    request<{ ok: boolean }>('DELETE', `/api/docs/spaces/${id}/org-permissions/${departmentId}`),
  searchDocs: (q: string) => request<DocNodeSummary[]>('GET', `/api/docs/search?q=${encodeURIComponent(q)}`),
  clientConfig: () =>
    request<{
      ice_servers: RTCIceServer[]
      max_upload_mb: number
      meeting_ai: { asr_ready: boolean; llm_ready: boolean; chunk_seconds?: number; upload_concurrency?: number }
    }>('GET', '/api/config'),
  uploadFile: (file: File, onProgress?: (pct: number) => void) =>
    new Promise<FileMeta>((resolve, reject) => {
      const xhr = new XMLHttpRequest()
      xhr.open('POST', '/api/files')
      const token = getStoredToken()
      if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`)
      if (orgHeader) xhr.setRequestHeader('X-Org-Id', orgHeader)
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable && onProgress) onProgress(Math.round((e.loaded / e.total) * 100))
      }
      xhr.onload = () => {
        let data: any = null
        try {
          data = JSON.parse(xhr.responseText)
        } catch {
          data = null
        }
        if (xhr.status >= 200 && xhr.status < 300) resolve(data as FileMeta)
        else reject(new ApiError(httpErrorMessage(xhr.status, data && typeof data.error === 'string' ? data.error : ''), xhr.status))
      }
      xhr.onerror = () => reject(new ApiError('网络连接异常，文件上传失败，请检查网络后重试', 0))
      xhr.ontimeout = () => reject(new ApiError('文件上传超时，请稍后重试', 0))
      const fd = new FormData()
      fd.append('file', file)
      xhr.send(fd)
    }),
  fileUrl: (id: string, download = false) =>
    `/api/files/${id}?token=${encodeURIComponent(getStoredToken() || '')}${download ? '&download=1' : ''}`,
}
