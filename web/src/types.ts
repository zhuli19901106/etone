export interface UserStatus {
  emoji: string
  text: string
  expires_at?: string | null
}

export interface User {
  id: string
  username: string
  display_name: string
  avatar_color: string
  is_platform_admin?: boolean
  is_super_admin?: boolean
  status?: UserStatus | null
}

export interface Org {
  id: string
  name: string
  is_personal: boolean
  role: string
}

export interface OrgMember extends User {
  role: string
  department_ids: string[]
  title: string
  employee_no: string
  employment_type: string
  work_email: string
  manager_id?: string | null
  phone: string
  signature: string
}

export interface OrgProfileInput {
  title: string
  employee_no: string
  employment_type: string
  work_email: string
  phone: string
  signature: string
  manager_id: string
}

export interface Department {
  id: string
  name: string
  parent_id: string | null
  leader_id?: string | null
  member_ids: string[]
}

export interface FileMeta {
  id: string
  org_id: string
  uploader_id: string
  name: string
  mime: string
  size: number
  created_at: string
}

export interface MessageReaction {
  emoji: string
  users: User[]
}

export interface Message {
  id: string
  conversation_id: string
  seq: number
  sender: User | null
  kind: string
  content: any
  file_id?: string
  created_at: string
  /** Only present for the sender's own messages. */
  read_by?: string[]
  reactions?: MessageReaction[]
}

export interface Conversation {
  id: string
  org_id: string
  type: 'direct' | 'group'
  name: string
  members: User[]
  last_message?: Message
  last_seq: number
  last_read_seq: number
  unread: number
  muted: boolean
  pinned: boolean
  created_at: string
}

export interface MeetingSegment {
  id: string
  meeting_id: string
  user_id: string
  speaker_name: string
  text: string
  started_at?: string
  ended_at?: string
  created_at: string
}

export interface MeetingMinutes {
  meeting_id: string
  status: string
  summary: string
  error: string
  model: string
  summarized_segment_count?: number
  segments: MeetingSegment[]
  updated_at?: string
}

export interface DocSpace {
  id: string
  org_id: string
  name: string
  description: string
  kind: string
  created_by: string
  created_at: string
  updated_at: string
  role?: string
  member_count: number
  doc_count: number
}

export interface DocSpaceMember {
  user_id: string
  username: string
  display_name: string
  avatar_color: string
  role: string
  joined_at: string
}

export interface DocBreadcrumb {
  id: string
  title: string
  type: string
}

export interface DocNode {
  id: string
  org_id: string
  space_id: string
  parent_id: string | null
  type: 'folder' | 'doc' | 'sheet'
  title: string
  content?: string
  created_by?: string
  updated_by?: string
  meeting_id?: string
  created_at: string
  updated_at: string
  role?: string
  children?: DocNode[]
}

export interface DocPermission {
  user_id: string
  username: string
  display_name: string
  avatar_color: string
  role: string
  granted_by?: string
  created_at: string
}

export interface DocOrgPermission {
  department_id: string
  name: string
  parent_id?: string
  role: string
  granted_by?: string
  created_at: string
}

export interface DocNodeDetail extends DocNode {
  space_name: string
  space_kind: string
  can_edit: boolean
  can_manage: boolean
  creator?: User
  updated_by_user?: User
  breadcrumb: DocBreadcrumb[]
  permissions?: DocPermission[]
  org_permissions?: DocOrgPermission[]
}

export interface DocNodeSummary {
  id: string
  space_id: string
  space_name: string
  space_kind: string
  parent_id: string | null
  type: string
  title: string
  role: string
  shared: boolean
  meeting_id?: string
  updated_at: string
  snippet?: string
}

export interface DocsOverview {
  spaces: DocSpace[]
  recent: DocNodeSummary[]
  shared: DocNodeSummary[]
}

export interface DocSpaceTree {
  space: DocSpace
  nodes: DocNode[]
}

export interface DocPermissionsResponse {
  effective_role: string
  can_manage: boolean
  permissions: DocPermission[]
  org_permissions: DocOrgPermission[]
}

export interface ASRDownloadState {
  status: 'idle' | 'downloading' | 'done' | 'error' | string
  downloaded: number
  total: number
  percent: number
  error?: string
}

export interface ASRRuntimeView {
  installed: boolean
  path: string
  version: string
  state?: ASRDownloadState
}

export interface ASRModelView {
  id: string
  name: string
  description: string
  size_mb: number
  file_name: string
  downloaded: boolean
  size_bytes: number
  active: boolean
  state?: ASRDownloadState
}

export interface ASRModelsStatus {
  runtime: ASRRuntimeView
  models: ASRModelView[]
  active_model_id: string
  platform: string
}

export interface AISettings {
  llm_enabled: boolean
  llm_base_url: string
  llm_api_key_set: boolean
  llm_model: string
  asr_provider: string
  asr_base_url: string
  asr_api_key_set: boolean
  asr_model: string
  asr_language: string
  whisper_binary: string
  whisper_model_path: string
  asr_ready: boolean
  llm_ready: boolean
}

export interface AISettingsInput {
  llm_enabled: boolean
  llm_base_url: string
  llm_api_key: string
  llm_model: string
  asr_provider: string
  asr_base_url: string
  asr_api_key: string
  asr_model: string
  asr_language: string
  whisper_binary: string
  whisper_model_path: string
}

export interface MeetingInviteInfo {
  id: string
  meeting_id: string
  from_user: User
  to_user_id: string
  title: string
  conversation_id: string
  conversation_name: string
  media: string
  direct_call?: boolean
  timeout_seconds?: number
  created_at: string
}

export interface Meeting {
  id: string
  org_id: string
  conversation_id: string
  title: string
  media: 'audio' | 'video'
  status: 'active' | 'ended'
  created_by: string
  direct_call?: boolean
  created_at: string
  ended_at?: string
  participants: User[]
}

export interface CalendarEvent {
  id: string
  org_id: string
  title: string
  description: string
  location: string
  start_at: string
  end_at: string
  all_day: boolean
  reminder_minutes: number
  color: string
  created_by: string
  creator?: User
  participants: User[]
  can_edit: boolean
  source_type?: string
  source_id?: string | null
  source_key?: string
  reminder_sent_at?: string | null
  created_at: string
  updated_at: string
}

export interface CalendarEventInput {
  title: string
  description: string
  location: string
  start_at: string
  end_at: string
  all_day: boolean
  reminder_minutes: number
  color: string
  participant_ids: string[]
}

export interface Todo {
  id: string
  org_id: string
  title: string
  description: string
  assignee_id: string | null
  assignee?: User | null
  created_by: string
  creator?: User
  due_at: string | null
  due_all_day: boolean
  priority: 'low' | 'normal' | 'high' | string
  status: 'open' | 'done' | string
  source_type?: string
  source_id?: string | null
  source_key?: string
  completed_at?: string | null
  created_at: string
  updated_at: string
  can_edit: boolean
  can_complete: boolean
}

export interface TodoInput {
  title: string
  description: string
  assignee_id: string
  due_at: string
  due_all_day: boolean
  priority: string
}

export interface MeetingTodoDraft {
  id: string
  org_id: string
  meeting_id: string
  doc_id?: string | null
  title: string
  description: string
  location: string
  assignee_id: string | null
  assignee?: User | null
  assignee_raw: string
  due_text: string
  start_at: string | null
  end_at: string | null
  all_day: boolean
  include_calendar: boolean
  source_quote: string
  state: 'pending' | 'confirmed' | string
  todo_id?: string | null
  event_id?: string | null
  confirmed_at?: string | null
  created_at: string
  updated_at: string
}

export interface MeetingTodoDraftsResponse {
  can_manage: boolean
  extracted: boolean
  status: string
  error: string
  drafts: MeetingTodoDraft[]
}

export interface CalendarReminder {
  id: string
  title: string
  location: string
  start_at: string
  end_at: string
  all_day: boolean
  reminder_minutes: number
}

export interface WSEvent {
  type: string
  data: any
}

export interface OrgInvite {
  id: string
  org_id: string
  code: string
  created_by: string
  max_uses: number
  used_count: number
  expires_at?: string
  revoked: boolean
  created_at: string
}

export interface AdminUser extends User {
  created_at: string
  orgs: Org[]
  department_ids?: string[]
}

export interface AdminOrg {
  id: string
  name: string
  is_personal: boolean
  created_by: string
  created_at: string
  member_count: number
}

export interface AdminOverview {
  orgs: AdminOrg[]
  user_count: number
  org_count: number
}

export interface PaginatedAdminUsers {
  users: AdminUser[]
  total: number
  page: number
  page_size: number
}

export interface OrgDirectoryResponse {
  members: OrgMember[]
  total: number
  page: number
  page_size: number
}

export type GlobalSearchType = 'people' | 'groups' | 'departments' | 'docs'

export interface GlobalSearchSection<T> {
  items: T[]
  total: number
  has_more: boolean
  next_offset: number
}

export interface SearchPerson extends OrgMember {
  department_paths: string[]
}

export interface SearchGroup {
  id: string
  name: string
  member_count: number
  last_activity_at: string
  created_at: string
}

export interface SearchDepartment extends Department {
  path: string
  path_names: string[]
  depth: number
  subtree_member_count: number
}

export interface GlobalSearchResponse {
  query: string
  people: GlobalSearchSection<SearchPerson>
  groups: GlobalSearchSection<SearchGroup>
  departments: GlobalSearchSection<SearchDepartment>
  docs: GlobalSearchSection<DocNodeSummary>
}
