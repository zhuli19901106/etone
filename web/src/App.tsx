import { friendlyError } from './errors'
import { useEffect, useRef, useState } from 'react'
import { api, getStoredToken, setApiOrg, storeToken, type AuthResult } from './api'
import { parseRoute, routePath, syncUrl, type MainTab, type ParsedRoute } from './nav'
import { getStoredValue, removeStoredValue, setStoredValue } from './storage'
import { realtime } from './realtime'
import type { CalendarReminder, Conversation, Department, Meeting, MeetingInviteInfo, Message, Org, OrgMember, User, WSEvent } from './types'
import { MemberPickerModal } from './MemberPickerModal'
import { IncomingCallModal } from './IncomingCallModal'
import { OutgoingCallModal } from './OutgoingCallModal'
import { AuthPage } from './AuthPage'
import { ConversationList } from './ConversationList'
import { ChatView, type UploadingState } from './ChatView'
import { SearchPanel } from './SearchPanel'
import { AddMembersModal } from './AddMembersModal'
import { ConversationSettingsPanel } from './ConversationSettingsPanel'
import { ContactsView } from './ContactsView'
import { AdminView } from './AdminView'
import { DocsView } from './DocsView'
import { CalendarView } from './CalendarView'
import { MeetingOverlay } from './MeetingOverlay'
import { SettingsModal } from './SettingsModal'
import { ProfileCard } from './ProfileCard'
import { StatusModal } from './StatusModal'
import { StatusBadge } from './StatusBadge'
import { Avatar } from './components/Avatar'
import { initials } from './util'

interface OutgoingCall {
  meetingId: string
  inviteId: string
  userId: string
  userName: string
  avatarColor: string
  media: 'audio' | 'video'
  createdAt: string
  timeoutSeconds: number
}

function reminderTimeLabel(r: CalendarReminder) {
  const s = new Date(r.start_at)
  const e = new Date(r.end_at)
  if (Number.isNaN(s.getTime())) return ''
  if (r.all_day) return `${s.getMonth() + 1}月${s.getDate()}日 全天`
  const day = `${s.getMonth() + 1}月${s.getDate()}日`
  const range = `${String(s.getHours()).padStart(2, '0')}:${String(s.getMinutes()).padStart(2, '0')} - ${String(e.getHours()).padStart(2, '0')}:${String(e.getMinutes()).padStart(2, '0')}`
  return `${day} ${range}`
}

export default function App() {
  const initialRouteRef = useRef<ParsedRoute | null>(null)
  if (!initialRouteRef.current) initialRouteRef.current = parseRoute()
  const [token, setToken] = useState<string | null>(() => getStoredToken())
  const [booted, setBooted] = useState(false)
  const [me, setMe] = useState<User | null>(null)
  const [orgs, setOrgs] = useState<Org[]>([])
  const [orgId, setOrgId] = useState<string>(() => getStoredValue('etone_org') || '')
  const [org, setOrg] = useState<Org | null>(null)
  const [tab, setTab] = useState<MainTab>(() => initialRouteRef.current!.tab)
  const [docsDocId, setDocsDocId] = useState<string | null>(() =>
    initialRouteRef.current!.tab === 'docs' ? initialRouteRef.current!.entityId : null,
  )
  const [contactsDeptId, setContactsDeptId] = useState<string | null>(() =>
    initialRouteRef.current!.tab === 'contacts' ? initialRouteRef.current!.entityId : null,
  )
  const [conversations, setConversations] = useState<Conversation[]>([])
  const [activeConvId, setActiveConvId] = useState<string | null>(() =>
    initialRouteRef.current!.tab === 'messages' ? initialRouteRef.current!.entityId : null,
  )
  const [messages, setMessages] = useState<Message[]>([])
  const [hasMore, setHasMore] = useState(false)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [members, setMembers] = useState<OrgMember[]>([])
  const [departments, setDepartments] = useState<Department[]>([])
  const [online, setOnline] = useState<Set<string>>(new Set())
  const [uploading, setUploading] = useState<UploadingState | null>(null)
  const [meeting, setMeeting] = useState<Meeting | null>(null)
  const [searchOpen, setSearchOpen] = useState(false)
  const [addMembersOpen, setAddMembersOpen] = useState(false)
  const [convSettingsOpen, setConvSettingsOpen] = useState(false)
  const [highlightMessageId, setHighlightMessageId] = useState<string | null>(null)
  const [meetingAlreadyJoined, setMeetingAlreadyJoined] = useState(false)
  const [accountMenuOpen, setAccountMenuOpen] = useState(false)
  const [toast, setToast] = useState('')
  const [orgLoadError, setOrgLoadError] = useState('')
  const [wsConnected, setWsConnected] = useState(false)
  const [showGroupModal, setShowGroupModal] = useState(false)
  const [groupName, setGroupName] = useState('')
  const [groupSelected, setGroupSelected] = useState<Set<string>>(new Set())
  const [groupBusy, setGroupBusy] = useState(false)
  const [groupError, setGroupError] = useState('')
  const [showSettings, setShowSettings] = useState(false)
  const [statusModalOpen, setStatusModalOpen] = useState(false)
  const [showStartMeeting, setShowStartMeeting] = useState(false)
  const [incomingInvites, setIncomingInvites] = useState<MeetingInviteInfo[]>([])
  const [outgoingCall, setOutgoingCall] = useState<OutgoingCall | null>(null)
  const [profileUserId, setProfileUserId] = useState<string | null>(null)
  const [calendarReminder, setCalendarReminder] = useState<CalendarReminder | null>(null)
  const [calendarFocus, setCalendarFocus] = useState<{ id: string; startAt?: string } | null>(null)
  const [signatureDraft, setSignatureDraft] = useState('')
  const [savingSig, setSavingSig] = useState(false)
  const [showJoinModal, setShowJoinModal] = useState(false)
  const [joinCode, setJoinCode] = useState('')
  const [joinError, setJoinError] = useState('')
  const [joinBusy, setJoinBusy] = useState(false)
  const [pendingInvite, setPendingInvite] = useState<string>(() => {
    try {
      const fromUrl = new URLSearchParams(window.location.search).get('invite') || ''
      if (fromUrl) sessionStorage.setItem('etone_pending_invite', fromUrl)
      return fromUrl || sessionStorage.getItem('etone_pending_invite') || ''
    } catch {
      return ''
    }
  })

  const meRef = useRef<User | null>(null)
  meRef.current = me
  const orgIdRef = useRef(orgId)
  orgIdRef.current = orgId
  const outgoingCallRef = useRef<OutgoingCall | null>(null)
  outgoingCallRef.current = outgoingCall
  const activeConvRef = useRef<string | null>(null)
  const refreshConvRef = useRef<() => void>(() => {})
  const toastTimer = useRef<number | undefined>(undefined)
  const activeDirectPeerId =
    conversations.find((c) => c.id === activeConvId && c.type === 'direct')?.members.find((m) => m.id !== me?.id)?.id || ''

  function notify(msg: string) {
    setToast(msg)
    if (toastTimer.current) window.clearTimeout(toastTimer.current)
    toastTimer.current = window.setTimeout(() => setToast(''), 2800)
  }

  // Any stray async error must degrade to a friendly toast instead of a raw
  // console error / broken UI. Expected errors are handled at their call sites.
  useEffect(() => {
    const onRejection = (e: PromiseRejectionEvent) => {
      const raw = e.reason instanceof Error ? e.reason.message : String(e.reason || '')
      if (/AbortError|aborted|cancelled|The user aborted a request/i.test(raw)) return
      console.warn('Unhandled async error suppressed', e.reason)
      notify(friendlyError(e.reason, '操作未完成，请稍后重试'))
    }
    window.addEventListener('unhandledrejection', onRejection)
    return () => window.removeEventListener('unhandledrejection', onRejection)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Session expired: gracefully return to login instead of leaving the UI in a
  // broken state with failing requests everywhere.
  useEffect(() => {
    const onUnauthorized = () => {
      if (!getStoredToken()) return
      notify('登录已失效，请重新登录')
      logout()
    }
    window.addEventListener('etone:unauthorized', onUnauthorized)
    return () => window.removeEventListener('etone:unauthorized', onUnauthorized)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  async function refreshConversations() {
    try {
      const list = await api.listConversations()
      setConversations(list)
    } catch {
      // keep current list
    }
  }
  refreshConvRef.current = refreshConversations

  function applyAuth(res: AuthResult) {
    storeToken(res.token)
    setToken(res.token)
    setMe(res.user)
    setOrgs(res.orgs)
    setBooted(true)
    const saved = getStoredValue('etone_org') || orgId
    const preferred = res.orgs.some((o) => o.id === saved) ? saved : res.orgs[0]?.id || ''
    setStoredValue('etone_org', preferred)
    setOrgId(preferred)
  }

  function logout() {
    realtime.disconnect()
    storeToken(null)
    setToken(null)
    setMe(null)
    setOrgs([])
    setOrg(null)
    setOrgId('')
    removeStoredValue('etone_org')
    activeConvRef.current = null
    setActiveConvId(null)
    setMessages([])
    setConversations([])
    setMembers([])
    setDepartments([])
    setOnline(new Set())
    setMeeting(null)
    setTab('messages')
    setDocsDocId(null)
    setContactsDeptId(null)
    setActiveConvId(null)
    activeConvRef.current = null
    setStatusModalOpen(false)
    setApiOrg('')
    syncUrl('/')
  }

  // Boot: restore session from stored token.
  useEffect(() => {
    let cancelled = false
    const stored = getStoredToken()
    if (!stored) {
      setBooted(true)
      return
    }
    api
      .me()
      .then((res) => {
        if (cancelled) return
        setToken(stored)
        setMe(res.user)
        setOrgs(res.orgs)
        const saved = getStoredValue('etone_org') || ''
        const preferred = res.orgs.some((o) => o.id === saved) ? saved : res.orgs[0]?.id || ''
        setStoredValue('etone_org', preferred)
        setOrgId(preferred)
      })
      .catch(() => {
        if (!cancelled) logout()
      })
      .finally(() => {
        if (!cancelled) setBooted(true)
      })
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Load org data + connect websocket whenever token/org changes.
  useEffect(() => {
    if (!token || !me || !orgId) return
    let cancelled = false
    const route = parseRoute()
    const routeTab: MainTab = route.tab === 'admin' && !me.is_platform_admin ? 'messages' : route.tab
    setApiOrg(orgId)
    activeConvRef.current = null
    setActiveConvId(null)
    setMessages([])
    setHasMore(false)
    setMeeting(null)
    setProfileUserId(null)
    setCalendarReminder(null)
    setCalendarFocus(null)
    setSearchOpen(false)
    setAddMembersOpen(false)
    setConvSettingsOpen(false)
    setHighlightMessageId(null)
    setShowStartMeeting(false)
    setIncomingInvites([])
    setOutgoingCall(null)
    setOrg(null)
    setConversations([])
    setMembers([])
    setDepartments([])
    setOnline(new Set())
    setTab(routeTab)
    setDocsDocId(routeTab === 'docs' ? route.entityId : null)
    setContactsDeptId(routeTab === 'contacts' ? route.entityId : null)
    setStatusModalOpen(false)
    setOrgLoadError('')
    realtime.connect(token, orgId)
    Promise.all([
      api.getOrg(),
      api.listConversations(),
      api.listMembers(),
      api.listDepartments(),
      api.online(),
      api.listMyMeetingInvites(),
    ])
      .then(([o, convs, mems, depts, on, invites]) => {
        if (cancelled) return
        setOrg(o)
        setConversations(convs)
        setMembers(mems)
        setDepartments(depts)
        setOnline(new Set(on.user_ids))
        setIncomingInvites(Array.isArray(invites) ? invites : [])
        if (routeTab === 'messages' && route.entityId && convs.some((c) => c.id === route.entityId)) {
          void openConversation(route.entityId)
        }
      })
      .catch((err) => {
        if (!cancelled) {
          const msg = friendlyError(err, '加载组织数据失败，请稍后重试')
          setOrgLoadError(msg)
          notify(msg)
        }
      })
    return () => {
      cancelled = true
      realtime.disconnect()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, me?.id, orgId])

  // Keep the browser URL in sync with the current page / selected entity so
  // F5 and Ctrl+F5 restore the exact view. Uses replaceState to avoid creating
  // noisy history entries on every selection.
  useEffect(() => {
    if (!token || !me || !org) return
    const entity =
      tab === 'messages' ? activeConvId : tab === 'contacts' ? contactsDeptId : tab === 'docs' ? docsDocId : null
    syncUrl(routePath(tab, entity))
  }, [tab, activeConvId, contactsDeptId, docsDocId, org, token, me?.id, me?.is_platform_admin])

  useEffect(() => {
    if (tab === 'admin' && me && !me.is_platform_admin) setTab('messages')
  }, [tab, me])

  // Handle browser back/forward when routes change (URL paths are shareable
  // and refreshable in addition to normal in-app navigation).
  useEffect(() => {
    const onPop = () => {
      const route = parseRoute()
      const nextTab: MainTab = route.tab === 'admin' && !meRef.current?.is_platform_admin ? 'messages' : route.tab
      setTab(nextTab)
      if (nextTab === 'messages') {
        if (route.entityId) {
          void openConversation(route.entityId)
        } else {
          activeConvRef.current = null
          setActiveConvId(null)
          setMessages([])
          setHasMore(false)
        }
      } else if (nextTab === 'contacts') {
        setContactsDeptId(route.entityId)
      } else if (nextTab === 'docs') {
        setDocsDocId(route.entityId)
      }
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Global realtime events.
  useEffect(() => {
    function handleEvent(ev: WSEvent) {
      switch (ev.type) {
        case 'ws.connected':
          setWsConnected(true)
          api
            .listMyMeetingInvites()
            .then((list) => {
              if (Array.isArray(list)) setIncomingInvites(list)
            })
            .catch(() => {})
          break
        case 'ws.disconnected':
          setWsConnected(false)
          break
        case 'conversation.new':
        case 'conversation.updated':
          refreshConvRef.current()
          break
        case 'message.updated': {
          const msg = ev.data as Message
          if (!msg || !msg.id) break
          if (msg.conversation_id === activeConvRef.current) {
            setMessages((prev) => prev.map((m) => (m.id === msg.id ? msg : m)))
          }
          setConversations((prev) =>
            prev.map((c) => (c.last_message?.id === msg.id ? { ...c, last_message: msg } : c)),
          )
          break
        }
        case 'message.new': {
          const msg = ev.data as Message
          const myId = meRef.current?.id
          const isActive = msg.conversation_id === activeConvRef.current
          const mine = msg.sender?.id === myId
          const mentioned = Array.isArray(msg.content?.mentions)
            ? (msg.content.mentions as { id?: string }[]).some((m) => m && m.id === myId)
            : false
          if (myId && !mine && mentioned) {
            notify(`${msg.sender?.display_name || '有人'} 在消息中提到了你`)
          }
          if (isActive) {
            setMessages((prev) => (prev.some((m) => m.id === msg.id) ? prev : [...prev, msg].sort((a, b) => a.seq - b.seq)))
          }
          setConversations((prev) => {
            const idx = prev.findIndex((c) => c.id === msg.conversation_id)
            if (idx === -1) {
              refreshConvRef.current()
              return prev
            }
            const old = prev[idx]
            const updated: Conversation = {
              ...old,
              last_message: msg,
              last_seq: Math.max(old.last_seq, msg.seq),
              last_read_seq: isActive && !mine ? Math.max(old.last_read_seq, msg.seq) : old.last_read_seq,
              unread: isActive || mine || old.muted ? 0 : old.unread + 1,
            }
            return [updated, ...prev.filter((_, i) => i !== idx)]
          })
          if (isActive && !mine) {
            api
              .markRead(msg.conversation_id, msg.seq)
              .then((r) => {
                setConversations((prev) =>
                  prev.map((c) =>
                    c.id === msg.conversation_id
                      ? { ...c, last_read_seq: Math.max(c.last_read_seq, r.last_read_seq), unread: 0 }
                      : c,
                  ),
                )
              })
              .catch(() => {})
          }
          break
        }
        case 'read.updated': {
          const d = ev.data
          if (!d) break
          if (d.user_id === meRef.current?.id) {
            setConversations((prev) =>
              prev.map((c) =>
                c.id === d.conversation_id
                  ? { ...c, last_read_seq: Math.max(c.last_read_seq, d.last_read_seq), unread: 0 }
                  : c,
              ),
            )
          } else if (d.conversation_id === activeConvRef.current) {
            const myId = meRef.current?.id
            const readSeq = Number(d.last_read_seq) || 0
            setMessages((prev) =>
              prev.map((m) => {
                if (m.sender?.id !== myId || m.seq > readSeq) return m
                if (m.read_by?.includes(d.user_id)) return m
                return { ...m, read_by: [...(m.read_by || []), d.user_id] }
              }),
            )
          }
          break
        }
        case 'message.reactions': {
          const d = ev.data
          if (!d?.message_id || !d?.conversation_id) break
          const reactions = Array.isArray(d.reactions) ? d.reactions : []
          if (d.conversation_id === activeConvRef.current) {
            setMessages((prev) => prev.map((m) => (m.id === d.message_id ? { ...m, reactions } : m)))
          }
          setConversations((prev) =>
            prev.map((c) => {
              if (c.id !== d.conversation_id) return c
              const last = c.last_message
              if (!last || last.id !== d.message_id) return c
              return { ...c, last_message: { ...last, reactions } }
            }),
          )
          break
        }
        case 'presence': {
          const { user_id, online: isOnline } = ev.data || {}
          if (!user_id) return
          setOnline((prev) => {
            const next = new Set(prev)
            if (isOnline) next.add(user_id)
            else next.delete(user_id)
            return next
          })
          break
        }
        case 'meeting.invite': {
          const info = ev.data as MeetingInviteInfo
          if (info && info.meeting_id && info.id) {
            setIncomingInvites((prev) => (prev.some((i) => i.id === info.id) ? prev : [...prev, info]))
          }
          break
        }
        case 'meeting.invite.updated': {
          const d = ev.data
          if (d?.invite_id) {
            setIncomingInvites((prev) => prev.filter((i) => i.id !== d.invite_id))
            if (d.status === 'missed' && d.reason === 'timeout') notify('未接听：邀请已超时')
            else if (d.status === 'missed' || d.status === 'ended') notify('会议已结束或邀请已取消')
          }
          break
        }
        case 'meeting.invite.result': {
          const d = ev.data
          const call = outgoingCallRef.current
          const isMyOutgoing = !!call && d?.meeting_id === call.meetingId
          if (d?.status === 'rejected') {
            if (isMyOutgoing) {
              setOutgoingCall(null)
              notify(`${d.to_name || call.userName}已拒绝通话`)
            } else {
              notify(`${d.to_name || '对方'}拒绝了会议邀请`)
            }
          } else if (d?.status === 'missed') {
            if (isMyOutgoing) {
              setOutgoingCall(null)
              notify(`${d.to_name || call.userName}未接听（超时）`)
            } else {
              notify(`${d.to_name || '对方'}未接听（超时）`)
            }
          } else if (d?.status === 'accepted') {
            if (isMyOutgoing) {
              setOutgoingCall(null)
              notify(`${d.to_name || call.userName}已接听，会议开始`)
              const m = d.meeting as Meeting | undefined
              if (m && m.id) {
                setMeetingAlreadyJoined(true)
                setMeeting(m)
              } else {
                api
                  .getMeeting(d.meeting_id)
                  .then((fresh) => {
                    setMeetingAlreadyJoined(true)
                    setMeeting(fresh)
                  })
                  .catch((err) => notify(friendlyError(err, '会议已结束或无法加入')))
              }
            } else {
              notify(`${d.to_name || '对方'}已接受会议邀请`)
            }
          }
          break
        }
        case 'user.status': {
          const d = ev.data
          if (!d?.user_id) break
          const status = d.status || undefined
          setMe((prev) => (prev && prev.id === d.user_id ? { ...prev, status } : prev))
          setMembers((prev) => prev.map((m) => (m.id === d.user_id ? { ...m, status } : m)))
          setConversations((prev) =>
            prev.map((c) => {
              let changed = false
              const nextMembers = c.members.map((m) => {
                if (m.id !== d.user_id) return m
                changed = true
                return { ...m, status }
              })
              return changed ? { ...c, members: nextMembers } : c
            }),
          )
          break
        }
        case 'calendar.reminder': {
          const r = ev.data as CalendarReminder
          if (r && r.id && r.title) setCalendarReminder(r)
          break
        }
        case 'calendar.changed': {
          const d = ev.data
          const myId = meRef.current?.id
          if (myId && Array.isArray(d?.invited_user_ids) && d.invited_user_ids.includes(myId)) {
            notify(`收到日程邀请：${d.title || '新日程'}`)
          }
          break
        }
        case 'todo.assigned': {
          const t = ev.data
          const myId = meRef.current?.id
          if (myId && t && t.assignee_id === myId && t.created_by !== myId) {
            notify(`你有一项新待办：${t.title || ''}`)
          }
          break
        }
        case 'org.member.changed': {
          if (ev.data?.org_id && ev.data.org_id === orgIdRef.current) {
            Promise.all([api.listMembers(), api.listDepartments()])
              .then(([mems, depts]) => {
                setMembers(mems)
                setDepartments(depts)
              })
              .catch(() => {})
          }
          break
        }
        case 'org.removed': {
          if (ev.data?.org_id && ev.data.org_id === orgIdRef.current) {
            notify('你已被移出当前组织')
            api
              .me()
              .then((res) => {
                setMe(res.user)
                setOrgs(res.orgs)
                const saved = getStoredValue('etone_org') || ''
                const nextOrg = res.orgs.some((o) => o.id === saved) && saved !== ev.data.org_id ? saved : res.orgs[0]?.id || ''
                if (nextOrg) {
                  setStoredValue('etone_org', nextOrg)
                  setOrgId(nextOrg)
                } else {
                  logout()
                }
              })
              .catch(() => logout())
          }
          break
        }
        default:
          break
      }
    }
    const off = realtime.addListener(handleEvent)
    return off
  }, [])

  // Subscribe only to the statuses currently visible to this user: the peer
  // of the open 1:1 chat and the user whose profile card is open. The server
  // also keeps every connection subscribed to its own status.
  useEffect(() => {
    if (!wsConnected || !me) return
    const ids = new Set<string>()
    if (activeDirectPeerId && activeDirectPeerId !== me.id) ids.add(activeDirectPeerId)
    if (profileUserId && profileUserId !== me.id) ids.add(profileUserId)
    realtime.send({ type: 'status.subscribe', user_ids: Array.from(ids) })
  }, [wsConnected, activeDirectPeerId, profileUserId, me?.id])

  function applyLocalMessage(msg: Message) {
    if (activeConvRef.current === msg.conversation_id) {
      setMessages((prev) => (prev.some((m) => m.id === msg.id) ? prev : [...prev, msg].sort((a, b) => a.seq - b.seq)))
    }
    setConversations((prev) => {
      const idx = prev.findIndex((c) => c.id === msg.conversation_id)
      if (idx === -1) {
        refreshConvRef.current()
        return prev
      }
      const old = prev[idx]
      const updated: Conversation = {
        ...old,
        last_message: msg,
        last_seq: Math.max(old.last_seq, msg.seq),
        last_read_seq: Math.max(old.last_read_seq, msg.seq),
        unread: 0,
      }
      return [updated, ...prev.filter((_, i) => i !== idx)]
    })
  }

  async function openConversation(id: string) {
    setTab('messages')
    activeConvRef.current = id
    setActiveConvId(id)
    setMessages([])
    setHasMore(false)
    setLoadingOlder(false)
    setSearchOpen(false)
    setAddMembersOpen(false)
    setConvSettingsOpen(false)
    setHighlightMessageId(null)
    setConversations((prev) => prev.map((c) => (c.id === id ? { ...c, unread: 0 } : c)))
    try {
      const msgs = await api.listMessages(id)
      if (activeConvRef.current !== id) return
      setMessages(msgs)
      setHasMore(msgs.length >= 50)
      const maxSeq = msgs.length ? msgs[msgs.length - 1].seq : 0
      if (maxSeq > 0) {
        api
          .markRead(id, maxSeq)
          .then((r) => {
            setConversations((prev) =>
              prev.map((c) => (c.id === id ? { ...c, unread: 0, last_read_seq: Math.max(c.last_read_seq, r.last_read_seq) } : c)),
            )
          })
          .catch(() => {})
      }
    } catch (err) {
      if (activeConvRef.current === id) notify(friendlyError(err, '加载消息失败'))
    }
  }

  async function loadOlder() {
    const id = activeConvRef.current
    if (!id || loadingOlder || messages.length === 0) return
    setLoadingOlder(true)
    try {
      const older = await api.listMessages(id, messages[0].seq)
      if (activeConvRef.current !== id) return
      if (older.length > 0) {
        setMessages((prev) => {
          const seen = new Set(prev.map((m) => m.id))
          return [...older.filter((m) => !seen.has(m.id)), ...prev]
        })
      }
      setHasMore(older.length >= 50)
    } catch (err) {
      notify(friendlyError(err, '加载更早消息失败'))
    } finally {
      setLoadingOlder(false)
    }
  }

  async function toggleReaction(messageId: string, emoji: string) {
    try {
      const res = await api.toggleMessageReaction(messageId, emoji)
      const reactions = Array.isArray(res.reactions) ? res.reactions : []
      if (activeConvRef.current === res.conversation_id) {
        setMessages((prev) => prev.map((m) => (m.id === res.message_id ? { ...m, reactions } : m)))
      }
      setConversations((prev) =>
        prev.map((c) => {
          if (c.id !== res.conversation_id) return c
          const last = c.last_message
          if (!last || last.id !== res.message_id) return c
          return { ...c, last_message: { ...last, reactions } }
        }),
      )
    } catch (err) {
      notify(friendlyError(err, '表情回复失败'))
    }
  }

  async function sendText(text: string) {
    const id = activeConvRef.current
    if (!id) return
    try {
      const msg = await api.sendMessage(id, { kind: 'text', text })
      applyLocalMessage(msg)
    } catch (err) {
      notify(friendlyError(err, '发送失败'))
      throw err
    }
  }

  async function sendFiles(files: File[]): Promise<File[]> {
    const convId = activeConvRef.current
    if (!convId || files.length === 0) return files.slice()
    const failed: File[] = []
    try {
      for (let i = 0; i < files.length; i++) {
        setUploading({ index: i + 1, total: files.length, pct: 0 })
        try {
          const meta = await api.uploadFile(files[i], (pct) =>
            setUploading({ index: i + 1, total: files.length, pct }),
          )
          const msg = await api.sendMessage(convId, { kind: 'file', file_id: meta.id })
          applyLocalMessage(msg)
        } catch (err) {
          failed.push(files[i])
          notify(friendlyError(err, `上传 ${files[i].name} 失败，请稍后重试`))
        }
      }
    } finally {
      setUploading(null)
    }
    return failed
  }

  async function addMembersToConversation(userIds: string[], name?: string) {
    const convId = activeConvRef.current
    if (!convId) throw new Error('未选择会话')
    const currentConv = conversations.find((c) => c.id === convId)
    const wasDirect = currentConv?.type === 'direct'
    const updated = await api.addConversationMembers(convId, userIds, name)
    setConversations((prev) => {
      const exists = prev.some((c) => c.id === updated.id)
      return exists ? prev.map((c) => (c.id === updated.id ? updated : c)) : [updated, ...prev]
    })
    setAddMembersOpen(false)
    notify(wasDirect ? `已创建群聊「${updated.name}」，历史消息已保留` : '已添加群成员')
  }

  async function renameConversation(name: string) {
    const convId = activeConvRef.current
    if (!convId) return
    const updated = await api.renameConversation(convId, name)
    setConversations((prev) => prev.map((c) => (c.id === updated.id ? updated : c)))
    notify('群名称已更新')
  }

  async function updateConversationSettings(patch: { muted?: boolean; pinned?: boolean }) {
    const convId = activeConvRef.current
    if (!convId) return
    // Optimistic update so quick consecutive toggles (pin + mute) both register.
    setConversations((prev) =>
      prev.map((c) =>
        c.id === convId
          ? {
              ...c,
              ...(patch.muted !== undefined ? { muted: patch.muted } : {}),
              ...(patch.pinned !== undefined ? { pinned: patch.pinned } : {}),
              ...(patch.muted ? { unread: 0 } : {}),
            }
          : c,
      ),
    )
    try {
      await api.updateConversationSettings(convId, patch)
      await refreshConversations()
      if (patch.muted !== undefined) notify(patch.muted ? '已开启消息免打扰' : '已关闭消息免打扰')
      if (patch.pinned !== undefined) notify(patch.pinned ? '已置顶会话' : '已取消置顶')
    } catch (err) {
      notify(friendlyError(err, '更新会话设置失败'))
      refreshConvRef.current()
    }
  }

  async function clearConversationHistory() {
    const convId = activeConvRef.current
    if (!convId) return
    await api.updateConversationSettings(convId, { clear_history: true })
    setMessages([])
    setHasMore(false)
    setConversations((prev) => prev.map((c) => (c.id === convId ? { ...c, last_message: undefined, unread: 0 } : c)))
    notify('已清空聊天记录')
  }

  async function leaveCurrentConversation() {
    const convId = activeConvRef.current
    if (!convId) return
    await api.leaveConversation(convId)
    setConversations((prev) => prev.filter((c) => c.id !== convId))
    setConvSettingsOpen(false)
    activeConvRef.current = null
    setActiveConvId(null)
    setMessages([])
    setHasMore(false)
    notify('已退出群聊')
  }

  async function jumpToMessage(msg: Message) {
    const convId = activeConvRef.current
    if (!convId) return
    setSearchOpen(false)
    try {
      const list = await api.listMessagesAround(convId, msg.seq)
      if (activeConvRef.current !== convId) return
      setMessages(list)
      setHasMore(list.length > 0 && list[0].seq > 1)
      setHighlightMessageId(msg.id)
      window.setTimeout(() => {
        setHighlightMessageId((cur) => (cur === msg.id ? null : cur))
      }, 2600)
    } catch (err) {
      notify(friendlyError(err, '定位消息失败'))
    }
  }

  async function startMeeting(inviteUserIds: string[]) {
    const id = activeConvRef.current
    if (!id) return
    // Unified meeting: default to microphone only; camera is an explicit opt-in.
    const m = await api.createMeeting(id, 'audio')
    setMeetingAlreadyJoined(true)
    setMeeting(m)
    if (inviteUserIds.length > 0) {
      try {
        const res = await api.inviteMeetingMembers(m.id, inviteUserIds)
        const count = res.invites?.length ?? 0
        if (count > 0) notify(`已邀请 ${count} 人加入会议`)
      } catch (err) {
        notify(friendlyError(err, '邀请成员失败'))
      }
    }
  }

  async function acceptMeetingInvite(invite: MeetingInviteInfo) {
    try {
      const m = await api.acceptMeetingInvite(invite.id)
      setIncomingInvites((prev) => prev.filter((i) => i.id !== invite.id))
      setMeetingAlreadyJoined(true)
      setMeeting(m)
    } catch (err) {
      setIncomingInvites((prev) => prev.filter((i) => i.id !== invite.id))
      notify(friendlyError(err, '加入会议失败'))
    }
  }

  async function rejectMeetingInvite(invite: MeetingInviteInfo) {
    setIncomingInvites((prev) => prev.filter((i) => i.id !== invite.id))
    try {
      await api.rejectMeetingInvite(invite.id)
    } catch (err) {
      notify(friendlyError(err, '拒绝邀请失败'))
    }
  }

  async function callUser(userId: string, media: 'audio' | 'video') {
    if (!userId || userId === me?.id) return
    if (outgoingCallRef.current) {
      notify('正在呼叫中，请先取消当前呼叫')
      return
    }
    const target = members.find((m) => m.id === userId)
    try {
      const conv = await api.directConversation(userId)
      setConversations((prev) =>
        prev.some((c) => c.id === conv.id) ? prev.map((c) => (c.id === conv.id ? conv : c)) : [conv, ...prev],
      )
      // Create the meeting in a pre-accept state: do NOT open the meeting
      // overlay yet. Only after the callee accepts do both sides join.
      const m = await api.createMeeting(conv.id, media, media === 'video' ? '视频通话' : '语音通话', true)
      try {
        const res = await api.inviteMeetingMembers(m.id, [userId])
        const inv = res.invites?.[0]
        if (!inv) throw new Error('对方暂时无法接听')
        setOutgoingCall({
          meetingId: m.id,
          inviteId: inv.id,
          userId,
          userName: target?.display_name || '对方',
          avatarColor: target?.avatar_color || '#3370ff',
          media,
          createdAt: inv.created_at || new Date().toISOString(),
          timeoutSeconds: inv.timeout_seconds && inv.timeout_seconds > 0 ? inv.timeout_seconds : 30,
        })
      } catch (err) {
        await api.endMeeting(m.id).catch(() => {})
        notify(friendlyError(err, '呼叫失败，请稍后重试'))
      }
    } catch (err) {
      notify(friendlyError(err, '发起通话失败，请稍后重试'))
    }
  }

  async function cancelOutgoingCall() {
    const call = outgoingCallRef.current
    if (!call) return
    setOutgoingCall(null)
    try {
      await api.endMeeting(call.meetingId)
    } catch (err) {
      notify(friendlyError(err, '取消呼叫失败'))
    }
  }

  async function joinMeetingFromCard(meetingId: string) {
    try {
      const m = await api.getMeeting(meetingId)
      if (m.status !== 'active') {
        notify('会议已结束')
        return
      }
      setMeetingAlreadyJoined(false)
      setMeeting(m)
    } catch (err) {
      notify(friendlyError(err, '加入会议失败'))
      throw err
    }
  }

  function switchOrg(id: string) {
    setAccountMenuOpen(false)
    setStoredValue('etone_org', id)
    if (id === orgId) return
    // Like Feishu: switching organization behaves like logout + login.
    // Drop the current realtime connection and all org-scoped state, then
    // re-bootstrap the whole app from /api/me and the new org's data.
    realtime.disconnect()
    setApiOrg('')
    window.location.assign('/')
  }

  async function refreshOrgs() {
    const res = await api.me()
    setMe(res.user)
    setOrgs(res.orgs)
  }

  function finishJoin(joinedOrg: Org, alreadyMember: boolean) {
    notify(alreadyMember ? `你已在组织「${joinedOrg.name}」中` : `已加入组织「${joinedOrg.name}」`)
    setAccountMenuOpen(false)
    setStoredValue('etone_org', joinedOrg.id)
    if (orgIdRef.current !== joinedOrg.id) {
      // Joining another org is also a re-login into that org's context.
      realtime.disconnect()
      setApiOrg('')
      window.location.assign('/')
    } else {
      setTab('messages')
    }
  }

  async function joinWithCode() {
    const code = joinCode.trim()
    if (!code || joinBusy) return
    setJoinBusy(true)
    setJoinError('')
    try {
      const res = await api.redeemInvite(code)
      await refreshOrgs()
      setShowJoinModal(false)
      setJoinCode('')
      finishJoin(res.org, res.already_member)
    } catch (err) {
      setJoinError(friendlyError(err, '加入组织失败'))
    } finally {
      setJoinBusy(false)
    }
  }

  // Handle ?invite=CODE links: redeem once logged in (kept across login/register via sessionStorage).
  useEffect(() => {
    if (!token || !me || !pendingInvite) return
    let cancelled = false
    const code = pendingInvite
    const clearInvite = () => {
      try {
        sessionStorage.removeItem('etone_pending_invite')
      } catch {
        // ignore
      }
      try {
        const url = new URL(window.location.href)
        if (url.searchParams.has('invite')) {
          url.searchParams.delete('invite')
          window.history.replaceState(null, '', url.pathname + (url.search || '') + url.hash)
        }
      } catch {
        // ignore
      }
    }
    api
      .redeemInvite(code)
      .then(async (res) => {
        if (cancelled) return
        await refreshOrgs()
        if (cancelled) return
        clearInvite()
        setPendingInvite('')
        finishJoin(res.org, res.already_member)
      })
      .catch((err) => {
        clearInvite()
        setPendingInvite('')
        if (!cancelled) notify(friendlyError(err, '加入组织失败'))
      })
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, me?.id, pendingInvite])

  async function createOrg() {
    setAccountMenuOpen(false)
    const name = window.prompt('输入组织名称：')
    if (!name || !name.trim()) return
    try {
      const o = await api.createOrg(name.trim())
      setOrgs((prev) => [...prev, o])
      switchOrg(o.id)
    } catch (err) {
      notify(friendlyError(err, '创建组织失败'))
    }
  }

  async function refreshDirectory() {
    try {
      const [mems, depts] = await Promise.all([api.listMembers(), api.listDepartments()])
      setMembers(mems)
      setDepartments(depts)
    } catch (err) {
      notify(friendlyError(err, '刷新通讯录失败'))
    }
  }

  function applyMyStatus(user: User) {
    setMe(user)
    setMembers((prev) => prev.map((m) => (m.id === user.id ? { ...m, status: user.status } : m)))
    setConversations((prev) =>
      prev.map((c) => ({
        ...c,
        members: c.members.map((m) => (m.id === user.id ? { ...m, status: user.status } : m)),
      })),
    )
  }

  async function saveSignature() {
    if (savingSig || !me) return
    const self = members.find((m) => m.id === me.id)
    const current = self?.signature || ''
    const next = signatureDraft.trim()
    if (next === current) return
    setSavingSig(true)
    try {
      await api.updateMyProfile({ phone: self?.phone || '', signature: next })
      await refreshDirectory()
      notify('个性签名已更新')
    } catch (err) {
      notify(friendlyError(err, '保存个性签名失败'))
      setSignatureDraft(current)
    } finally {
      setSavingSig(false)
    }
  }

  async function openDirect(userId: string) {
    try {
      const conv = await api.directConversation(userId)
      setConversations((prev) => (prev.some((c) => c.id === conv.id) ? prev.map((c) => (c.id === conv.id ? conv : c)) : [conv, ...prev]))
      openConversation(conv.id)
    } catch (err) {
      notify(friendlyError(err, '发起会话失败'))
    }
  }

  function openGroupModal() {
    setGroupName('')
    setGroupSelected(new Set())
    setGroupError('')
    setShowGroupModal(true)
  }

  function toggleGroupMember(id: string) {
    setGroupSelected((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  async function createGroup() {
    if (!groupName.trim() || groupBusy) return
    setGroupBusy(true)
    setGroupError('')
    try {
      const conv = await api.groupConversation(groupName.trim(), Array.from(groupSelected))
      setConversations((prev) => (prev.some((c) => c.id === conv.id) ? prev : [conv, ...prev]))
      setShowGroupModal(false)
      openConversation(conv.id)
    } catch (err) {
      setGroupError(friendlyError(err, '创建群聊失败'))
    } finally {
      setGroupBusy(false)
    }
  }

  if (!booted) {
    return <div className="boot-screen">正在加载…</div>
  }
  if (!token || !me) {
    return <AuthPage onAuth={applyAuth} invitePending={!!pendingInvite} />
  }

  const activeConv = conversations.find((c) => c.id === activeConvId) || null
  const currentOrgName = org?.name || orgs.find((o) => o.id === orgId)?.name || '易'
  const selfMember = members.find((m) => m.id === me.id) || null

  return (
    <div
      className="app"
      onContextMenu={(e) => {
        const target = e.target as HTMLElement
        if (target?.closest?.('input, textarea, [contenteditable="true"]')) return
        // Custom menus are shown on messages/attachments; blank areas stay quiet.
        if (!e.defaultPrevented) e.preventDefault()
      }}
    >
      <aside className="rail">
        <div className="account-switcher">
          <button
            className="rail-avatar"
            title="账号与切换组织"
            onClick={() => {
              if (!accountMenuOpen) setSignatureDraft(selfMember?.signature || '')
              setAccountMenuOpen((v) => !v)
            }}
          >
            <Avatar name={me.display_name} color={me.avatar_color} size={40} />
            <span className={`ws-dot${wsConnected ? ' on' : ''}`} title={wsConnected ? '实时连接正常' : '正在重连…'} />
          </button>
          {accountMenuOpen && (
            <>
              <div className="menu-backdrop" onClick={() => setAccountMenuOpen(false)} />
              <div className="account-menu">
                <div className="account-menu-head">
                  <Avatar name={me.display_name} color={me.avatar_color} size={44} />
                  <div className="account-menu-user">
                    <div className="account-menu-name-row">
                      <span className="account-menu-name">{me.display_name}</span>
                      <StatusBadge status={me.status} className="account-name-status" />
                    </div>
                    <div className="account-menu-username-line">
                      <span className="account-menu-username">@{me.username}</span>
                      <span className="account-online-pill">
                        {wsConnected ? '在线' : '重连中'}
                      </span>
                    </div>
                  </div>
                </div>
                <input
                  className="account-menu-signature"
                  value={signatureDraft}
                  onChange={(e) => setSignatureDraft(e.target.value)}
                  onBlur={saveSignature}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
                  }}
                  placeholder="输入你的个性签名..."
                  maxLength={100}
                />
                <div className="account-status-row">
                  <button
                    type="button"
                    className="account-status-btn"
                    onClick={() => {
                      setAccountMenuOpen(false)
                      setStatusModalOpen(true)
                    }}
                  >
                    {me.status ? '调整我的状态' : '＋ 状态'}
                  </button>
                  {me.status && <span className="account-status-expiry">{me.status.expires_at ? '到期自动清除' : '长期有效'}</span>}
                </div>
                <div className="account-menu-section-title">我的组织（点击切换）</div>
                <div className="account-menu-orgs">
                  {orgs.map((o) => (
                    <button
                      key={o.id}
                      className={`account-org-item${o.id === orgId ? ' active' : ''}`}
                      onClick={() => switchOrg(o.id)}
                      title={o.id === orgId ? '当前组织' : `切换到 ${o.name}`}
                    >
                      <span className="account-org-icon" style={{ background: o.is_personal ? '#8a94a6' : 'var(--primary)' }}>
                        {initials(o.name)}
                      </span>
                      <span className="account-org-body">
                        <span className="account-org-name">{o.name}</span>
                        <span className="account-org-role">
                          {o.is_personal ? '个人组织' : o.role === 'owner' ? '所有者' : o.role === 'admin' ? '管理员' : '成员'}
                        </span>
                      </span>
                      {o.id === orgId && <span className="account-org-check">✓</span>}
                    </button>
                  ))}
                </div>
                <div className="account-menu-actions">
                  <button className="account-menu-action" onClick={createOrg}>
                    ＋ 创建组织
                  </button>
                  <button
                    className="account-menu-action"
                    onClick={() => {
                      setAccountMenuOpen(false)
                      setJoinCode('')
                      setJoinError('')
                      setShowJoinModal(true)
                    }}
                  >
                    🔗 加入组织
                  </button>
                </div>
                <div className="account-menu-divider" />
                <button
                  className="account-menu-item"
                  onClick={() => {
                    setAccountMenuOpen(false)
                    setProfileUserId(me.id)
                  }}
                >
                  <span className="account-menu-item-icon">🪪</span> 我的个人名片
                </button>
                <button
                  className="account-menu-item"
                  onClick={() => {
                    setAccountMenuOpen(false)
                    window.open(window.location.origin + '/?multitab=1', '_blank')
                  }}
                >
                  <span className="account-menu-item-icon">➕</span> 登录更多账号
                </button>
                <div className="account-menu-divider" />
                <button
                  className="account-menu-item"
                  onClick={() => {
                    setAccountMenuOpen(false)
                    setShowSettings(true)
                  }}
                >
                  <span className="account-menu-item-icon">⚙</span> 设置
                </button>
                <button
                  className="account-menu-item danger"
                  onClick={() => {
                    setAccountMenuOpen(false)
                    logout()
                  }}
                >
                  <span className="account-menu-item-icon">⏻</span> 退出登录
                </button>
              </div>
            </>
          )}
        </div>
        <nav className="rail-nav">
          <button className={`rail-btn${tab === 'messages' ? ' active' : ''}`} onClick={() => setTab('messages')}>
            <span className="rail-icon">💬</span>
            <span>消息</span>
          </button>
          <button className={`rail-btn${tab === 'contacts' ? ' active' : ''}`} onClick={() => setTab('contacts')}>
            <span className="rail-icon">👥</span>
            <span>通讯录</span>
          </button>
          <button className={`rail-btn${tab === 'docs' ? ' active' : ''}`} onClick={() => setTab('docs')}>
            <span className="rail-icon">📚</span>
            <span>文档</span>
          </button>
          <button className={`rail-btn${tab === 'calendar' ? ' active' : ''}`} onClick={() => setTab('calendar')}>
            <span className="rail-icon">📅</span>
            <span>日历</span>
          </button>
          {me.is_platform_admin && (
            <button className={`rail-btn${tab === 'admin' ? ' active' : ''}`} onClick={() => setTab('admin')}>
              <span className="rail-icon">🛠️</span>
              <span>管理</span>
            </button>
          )}
        </nav>
      </aside>

      {tab === 'messages' ? (
        <>
          <ConversationList
            conversations={conversations}
            activeId={activeConvId}
            me={me}
            online={online}
            orgName={currentOrgName}
            storageKey={`${me.id}:${orgId}`}
            onSelect={openConversation}
            onNewGroup={openGroupModal}
            onOpenProfile={(userId) => {
              if (userId === me.id) {
                setProfileUserId(me.id)
                return
              }
              void openDirect(userId)
            }}
            onOpenDepartment={(deptId) => {
              setContactsDeptId(deptId)
              setTab('contacts')
            }}
            onOpenDoc={(docId) => {
              setDocsDocId(docId)
              setTab('docs')
            }}
          />
          {activeConv ? (
            <ChatView
              key={activeConv.id}
              conversation={activeConv}
              me={me}
              messages={messages}
              online={online}
              hasMore={hasMore}
              loadingOlder={loadingOlder}
              uploading={uploading}
              highlightMessageId={highlightMessageId}
              onSendText={sendText}
              onSendFiles={sendFiles}
              onToggleReaction={(messageId, emoji) => void toggleReaction(messageId, emoji)}
              onLoadOlder={loadOlder}
              onStartMeeting={() => setShowStartMeeting(true)}
              onStartCall={(userId, media) => void callUser(userId, media)}
              onJoinMeeting={joinMeetingFromCard}
              onOpenProfile={(userId) => setProfileUserId(userId)}
              onOpenSearch={() => setSearchOpen(true)}
              onOpenAddMembers={() => setAddMembersOpen(true)}
              onOpenSettings={() => setConvSettingsOpen(true)}
              onOpenDoc={(docId) => {
                setDocsDocId(docId)
                setTab('docs')
              }}
              notify={notify}
            />
          ) : (
            <section className="main-pane empty-pane">
              {orgLoadError ? (
                <div className="empty-state">
                  <div className="empty-logo">☁️</div>
                  <div className="empty-title">暂时无法加载数据</div>
                  <div className="empty-sub">{orgLoadError}</div>
                  <button type="button" className="btn btn-primary" onClick={() => window.location.reload()}>
                    重新加载
                  </button>
                </div>
              ) : (
                <div className="empty-state">
                  <div className="empty-logo">易</div>
                  <div className="empty-title">欢迎使用易通</div>
                  <div className="empty-sub">从左侧选择一个会话，或去通讯录开始新的对话</div>
                </div>
              )}
            </section>
          )}
        </>
      ) : tab === 'calendar' && org ? (
        <CalendarView
          key={`${me.id}:${orgId}`}
          me={me}
          orgMembers={members}
          notify={notify}
          storageKey={`${me.id}:${orgId}`}
          onOpenProfile={(userId) => setProfileUserId(userId)}
          focusRequest={calendarFocus}
          onFocusHandled={() => setCalendarFocus(null)}
        />
      ) : tab === 'docs' && org ? (
        <DocsView
          me={me}
          orgMembers={members}
          departments={departments}
          notify={notify}
          storageKey={`${me.id}:${orgId}`}
          initialDocId={docsDocId}
          onDocChange={(docId) => setDocsDocId(docId)}
          onOpenProfile={(userId) => setProfileUserId(userId)}
        />
      ) : tab === 'admin' && me.is_platform_admin ? (
        <AdminView refreshOrgs={refreshOrgs} onSwitchOrg={switchOrg} notify={notify} />
      ) : org ? (
        <ContactsView
          org={org}
          members={members}
          departments={departments}
          online={online}
          initialDeptId={contactsDeptId}
          onDeptChange={(deptId) => setContactsDeptId(deptId)}
          onRefresh={refreshDirectory}
          onOpenDirect={openDirect}
          onOpenProfile={(userId) => setProfileUserId(userId)}
          notify={notify}
        />
      ) : (
        <section className="main-pane empty-pane">
          <div className="empty-state">正在加载…</div>
        </section>
      )}

      {activeConv && searchOpen && (
        <SearchPanel conversation={activeConv} meId={me.id} onClose={() => setSearchOpen(false)} onJump={jumpToMessage} />
      )}

      {activeConv && addMembersOpen && (
        <AddMembersModal
          conversation={activeConv}
          orgMembers={members}
          me={me}
          onClose={() => setAddMembersOpen(false)}
          onSubmit={addMembersToConversation}
        />
      )}

      {activeConv && convSettingsOpen && (
        <ConversationSettingsPanel
          conversation={activeConv}
          me={me}
          onClose={() => setConvSettingsOpen(false)}
          onOpenProfile={(userId) => {
            setConvSettingsOpen(false)
            setProfileUserId(userId)
          }}
          onAddMembers={() => {
            setConvSettingsOpen(false)
            setAddMembersOpen(true)
          }}
          onRename={renameConversation}
          onToggleSetting={updateConversationSettings}
          onClearHistory={clearConversationHistory}
          onLeave={leaveCurrentConversation}
        />
      )}

      {activeConv && showStartMeeting && (
        <MemberPickerModal
          title="发起会议"
          members={members}
          excludeIds={[me.id]}
          confirmLabel="发起会议"
          onClose={() => setShowStartMeeting(false)}
          onSubmit={startMeeting}
        />
      )}

      {incomingInvites.length > 0 && (
        <IncomingCallModal
          key={incomingInvites[0].id}
          invite={incomingInvites[0]}
          onAccept={async () => {
            await acceptMeetingInvite(incomingInvites[0])
          }}
          onReject={async () => {
            await rejectMeetingInvite(incomingInvites[0])
          }}
        />
      )}

      {outgoingCall && !meeting && (
        <OutgoingCallModal
          key={outgoingCall.inviteId}
          target={{ display_name: outgoingCall.userName, avatar_color: outgoingCall.avatarColor }}
          media={outgoingCall.media}
          createdAt={outgoingCall.createdAt}
          timeoutSeconds={outgoingCall.timeoutSeconds}
          onCancel={() => void cancelOutgoingCall()}
        />
      )}

      {meeting && (
        <MeetingOverlay
          key={meeting.id}
          meeting={meeting}
          me={me}
          alreadyJoined={meetingAlreadyJoined}
          orgMembers={members}
          notify={notify}
          onOpenProfile={(userId) => setProfileUserId(userId)}
          onClose={() => setMeeting(null)}
        />
      )}

      {showGroupModal && (
        <div className="modal-backdrop" onClick={() => setShowGroupModal(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-title">发起群聊</div>
            <label className="modal-field">
              <span>群名称</span>
              <input autoFocus value={groupName} onChange={(e) => setGroupName(e.target.value)} placeholder="例如：项目讨论组" maxLength={64} />
            </label>
            <div className="modal-field">
              <span>选择成员（{groupSelected.size}）</span>
              <div className="member-picker">
                {members
                  .filter((m) => m.id !== me.id)
                  .map((m) => (
                    <label key={m.id} className={`picker-item${groupSelected.has(m.id) ? ' checked' : ''}`}>
                      <input type="checkbox" checked={groupSelected.has(m.id)} onChange={() => toggleGroupMember(m.id)} />
                      <Avatar name={m.display_name} color={m.avatar_color} size={28} />
                      <span>{m.display_name}</span>
                    </label>
                  ))}
                {members.filter((m) => m.id !== me.id).length === 0 && <div className="empty-small">组织中还没有其他成员，先去通讯录添加成员</div>}
              </div>
            </div>
            {groupError && <div className="auth-error">{groupError}</div>}
            <div className="modal-actions">
              <button className="btn btn-ghost" onClick={() => setShowGroupModal(false)}>
                取消
              </button>
              <button className="btn btn-primary" disabled={!groupName.trim() || groupBusy} onClick={createGroup}>
                {groupBusy ? '创建中…' : '创建群聊'}
              </button>
            </div>
          </div>
        </div>
      )}

      {showJoinModal && (
        <div className="modal-backdrop" onClick={() => setShowJoinModal(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-title">加入组织</div>
            <label className="modal-field">
              <span>邀请码</span>
              <input
                autoFocus
                value={joinCode}
                onChange={(e) => setJoinCode(e.target.value.toUpperCase())}
                placeholder="输入管理员分享的邀请码"
                onKeyDown={(e) => {
                  if (e.key === 'Enter') joinWithCode()
                }}
              />
            </label>
            {joinError && <div className="auth-error">{joinError}</div>}
            <div className="modal-actions">
              <button className="btn btn-ghost" onClick={() => setShowJoinModal(false)}>
                取消
              </button>
              <button className="btn btn-primary" disabled={!joinCode.trim() || joinBusy} onClick={joinWithCode}>
                {joinBusy ? '加入中…' : '加入组织'}
              </button>
            </div>
          </div>
        </div>
      )}

      {showSettings && (
        <SettingsModal
          me={me}
          org={org}
          selfMember={selfMember}
          onClose={() => setShowSettings(false)}
          onOpenProfile={() => {
            setShowSettings(false)
            setProfileUserId(me.id)
          }}
          notify={notify}
        />
      )}

      {statusModalOpen && (
        <StatusModal
          current={me.status}
          onClose={() => setStatusModalOpen(false)}
          onSaved={applyMyStatus}
          notify={notify}
        />
      )}

      {profileUserId && org && (() => {
        const profileMember = members.find((m) => m.id === profileUserId)
        if (!profileMember) return null
        return (
          <ProfileCard
            member={profileMember}
            members={members}
            departments={departments}
            orgName={org.name}
            currentUserId={me.id}
            canManage={org.role === 'owner' || org.role === 'admin'}
            onClose={() => setProfileUserId(null)}
            onMessage={
              profileMember.id !== me.id
                ? () => {
                    setProfileUserId(null)
                    openDirect(profileMember.id)
                  }
                : undefined
            }
            onVoiceCall={
              profileMember.id !== me.id
                ? () => {
                    setProfileUserId(null)
                    void callUser(profileMember.id, 'audio')
                  }
                : undefined
            }
            onVideoCall={
              profileMember.id !== me.id
                ? () => {
                    setProfileUserId(null)
                    void callUser(profileMember.id, 'video')
                  }
                : undefined
            }
            onSaved={refreshDirectory}
            notify={notify}
            elevated={!!meeting}
          />
        )
      })()}

      {calendarReminder && (
        <div className="calendar-reminder-card" role="alert">
          <div className="calendar-reminder-icon">🔔</div>
          <div className="calendar-reminder-body">
            <div className="calendar-reminder-title">{calendarReminder.title}</div>
            <div className="calendar-reminder-meta">
              {reminderTimeLabel(calendarReminder)}
              {calendarReminder.location ? ` · ${calendarReminder.location}` : ''}
            </div>
          </div>
          <div className="calendar-reminder-actions">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => {
                setCalendarFocus({ id: calendarReminder.id, startAt: calendarReminder.start_at })
                setTab('calendar')
                setCalendarReminder(null)
              }}
            >
              查看日程
            </button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setCalendarReminder(null)}>
              关闭
            </button>
          </div>
        </div>
      )}
      {toast && <div className="toast">{toast}</div>}
    </div>
  )
}
