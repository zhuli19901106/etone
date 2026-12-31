import { useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react'
import { api } from './api'
import { friendlyError } from './errors'
import { realtime } from './realtime'
import { usePersistentState } from './persist'
import { MemberPickerModal } from './MemberPickerModal'
import { Avatar } from './components/Avatar'
import type {
  CalendarEvent,
  CalendarEventInput,
  OrgMember,
  Todo,
  TodoInput,
  User,
} from './types'

interface Props {
  me: User
  orgMembers: OrgMember[]
  notify: (msg: string) => void
  storageKey: string
  onOpenProfile?: (userId: string) => void
  focusRequest?: { id: string; startAt?: string } | null
  onFocusHandled?: () => void
}

type CalMode = 'calendar' | 'todos'
type CalView = 'day' | 'week' | 'month'
type TodoFilter = 'assigned' | 'created' | 'done'

const HOUR_HEIGHT = 48

const WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日']
const COLORS = ['blue', 'green', 'orange', 'purple', 'red', 'teal']
const COLOR_LABELS: Record<string, string> = {
  blue: '蓝色',
  green: '绿色',
  orange: '橙色',
  purple: '紫色',
  red: '红色',
  teal: '青色',
}
const REMINDER_OPTIONS: { value: number; label: string }[] = [
  { value: -1, label: '不提醒' },
  { value: 0, label: '开始时' },
  { value: 5, label: '提前 5 分钟' },
  { value: 15, label: '提前 15 分钟' },
  { value: 30, label: '提前 30 分钟' },
  { value: 60, label: '提前 1 小时' },
  { value: 1440, label: '提前 1 天' },
]

function pad2(n: number) {
  return String(n).padStart(2, '0')
}

function startOfDay(d: Date) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0)
}

function addDays(d: Date, n: number) {
  const next = new Date(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds(), d.getMilliseconds())
  next.setDate(next.getDate() + n)
  return next
}

function addMonths(d: Date, n: number) {
  const next = new Date(d.getFullYear(), d.getMonth() + n, 1, 0, 0, 0, 0)
  const lastDay = new Date(next.getFullYear(), next.getMonth() + 1, 0).getDate()
  next.setDate(Math.min(d.getDate(), lastDay))
  return next
}

function startOfWeek(d: Date) {
  const base = startOfDay(d)
  const offset = (base.getDay() + 6) % 7 // Monday = 0
  return addDays(base, -offset)
}

function dateKey(d: Date) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

function parseDateKey(key: string) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key)
  if (!m) return startOfDay(new Date())
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 0, 0, 0, 0)
}

function toDateTimeInput(d: Date) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

function toDateInput(d: Date) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

function fmtClock(d: Date) {
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

function fmtMonthDay(d: Date) {
  return `${d.getMonth() + 1}月${d.getDate()}日`
}

function fmtEventRange(ev: Pick<CalendarEvent, 'start_at' | 'end_at' | 'all_day'>) {
  const s = new Date(ev.start_at)
  const e = new Date(ev.end_at)
  if (ev.all_day) {
    const sd = dateKey(s)
    const ed = dateKey(addDays(e, 0))
    if (sd === ed) return `${s.getFullYear()}年${fmtMonthDay(s)} 全天`
    return `${fmtMonthDay(s)} - ${fmtMonthDay(e)} 全天`
  }
  const sameDay = s.getFullYear() === e.getFullYear() && s.getMonth() === e.getMonth() && s.getDate() === e.getDate()
  if (sameDay) return `${s.getFullYear()}年${fmtMonthDay(s)} ${fmtClock(s)} - ${fmtClock(e)}`
  return `${fmtMonthDay(s)} ${fmtClock(s)} - ${fmtMonthDay(e)} ${fmtClock(e)}`
}

function fmtReminderLabel(minutes: number) {
  const found = REMINDER_OPTIONS.find((o) => o.value === minutes)
  if (found) return found.label
  if (minutes < 0) return '不提醒'
  if (minutes === 0) return '开始时'
  if (minutes % 1440 === 0) return `提前 ${minutes / 1440} 天`
  if (minutes % 60 === 0) return `提前 ${minutes / 60} 小时`
  return `提前 ${minutes} 分钟`
}

function rangesOverlapDay(ev: CalendarEvent, day: Date) {
  const ds = startOfDay(day).getTime()
  const de = addDays(startOfDay(day), 1).getTime()
  const s = new Date(ev.start_at).getTime()
  const e = new Date(ev.end_at).getTime()
  return s < de && e > ds
}

function eventDays(ev: CalendarEvent, rangeStart: Date, rangeEnd: Date) {
  const days: Date[] = []
  let cur = startOfDay(new Date(Math.max(new Date(ev.start_at).getTime(), rangeStart.getTime())))
  const last = startOfDay(new Date(Math.min(new Date(ev.end_at).getTime(), rangeEnd.getTime())))
  // All-day end_at is stored at 23:59:59, timed events may end exactly at midnight.
  if (!ev.all_day) {
    const e = new Date(ev.end_at)
    if (e.getHours() === 0 && e.getMinutes() === 0 && e.getSeconds() === 0 && last.getTime() > cur.getTime()) {
      last.setDate(last.getDate() - 1)
    }
  }
  while (cur.getTime() <= last.getTime() && days.length < 366) {
    days.push(new Date(cur))
    cur = addDays(cur, 1)
  }
  return days
}

function tzLabel() {
  const off = -new Date().getTimezoneOffset()
  const sign = off >= 0 ? '+' : '-'
  const abs = Math.abs(off)
  const h = Math.floor(abs / 60)
  const m = abs % 60
  return `GMT${sign}${h}${m ? `:${pad2(m)}` : ''}`
}

interface EventDraft {
  id?: string
  title: string
  description: string
  location: string
  allDay: boolean
  startLocal: string
  endLocal: string
  reminder: number
  color: string
  participantIds: string[]
}

function draftFromEvent(ev: CalendarEvent): EventDraft {
  const s = new Date(ev.start_at)
  const e = new Date(ev.end_at)
  return {
    id: ev.id,
    title: ev.title,
    description: ev.description || '',
    location: ev.location || '',
    allDay: ev.all_day,
    startLocal: ev.all_day ? toDateInput(s) : toDateTimeInput(s),
    endLocal: ev.all_day ? toDateInput(e) : toDateTimeInput(e),
    reminder: ev.reminder_minutes,
    color: ev.color || 'blue',
    participantIds: (ev.participants || []).map((p) => p.id),
  }
}

function draftForNew(day?: Date, hour?: number): EventDraft {
  const base = day ? startOfDay(day) : startOfDay(new Date())
  const h = hour === undefined ? (day ? 9 : new Date().getHours() + 1) : hour
  const s = new Date(base.getFullYear(), base.getMonth(), base.getDate(), Math.min(Math.max(h, 0), 23), 0, 0, 0)
  const e = new Date(s.getTime() + 60 * 60 * 1000)
  return {
    title: '',
    description: '',
    location: '',
    allDay: false,
    startLocal: toDateTimeInput(s),
    endLocal: toDateTimeInput(e),
    reminder: 15,
    color: 'blue',
    participantIds: [],
  }
}

export function CalendarView({ me, orgMembers, notify, storageKey, onOpenProfile, focusRequest, onFocusHandled }: Props) {
  const todayKey = dateKey(new Date())
  const [mode, setMode] = usePersistentState<CalMode>(`${storageKey}:calendar:mode`, 'calendar')
  const [view, setView] = usePersistentState<CalView>(`${storageKey}:calendar:view`, 'week')
  const [anchorKey, setAnchorKey] = usePersistentState<string>(`${storageKey}:calendar:anchor`, todayKey)
  const [todoFilter, setTodoFilter] = usePersistentState<TodoFilter>(`${storageKey}:calendar:todoFilter`, 'assigned')

  const anchorDate = useMemo(() => parseDateKey(anchorKey), [anchorKey])

  const [events, setEvents] = useState<CalendarEvent[]>([])
  const [eventsLoading, setEventsLoading] = useState(false)
  const [eventsRefresh, setEventsRefresh] = useState(0)
  const [todos, setTodos] = useState<Todo[]>([])
  const [todosLoading, setTodosLoading] = useState(false)
  const [todosRefresh, setTodosRefresh] = useState(0)

  const [eventModal, setEventModal] = useState<{ event?: CalendarEvent; readOnly: boolean; day?: Date; hour?: number; key: number } | null>(null)
  const [todoModal, setTodoModal] = useState<{ todo?: Todo; key: number } | null>(null)
  const [pendingOpenEventId, setPendingOpenEventId] = useState<string | null>(null)

  const timeScrollRef = useRef<HTMLDivElement | null>(null)
  const notifyRef = useRef(notify)
  notifyRef.current = notify

  const range = useMemo(() => {
    if (view === 'day') {
      const start = startOfDay(anchorDate)
      return { start, end: addDays(start, 1) }
    }
    if (view === 'week') {
      const start = startOfWeek(anchorDate)
      return { start, end: addDays(start, 7) }
    }
    const monthStart = new Date(anchorDate.getFullYear(), anchorDate.getMonth(), 1)
    const start = startOfWeek(monthStart)
    return { start, end: addDays(start, 42) }
  }, [view, anchorKey])

  useEffect(() => {
    let cancelled = false
    setEventsLoading(true)
    api
      .listCalendarEvents(range.start.toISOString(), range.end.toISOString())
      .then((list) => {
        if (!cancelled) setEvents(Array.isArray(list) ? list : [])
      })
      .catch((err) => {
        if (!cancelled) notifyRef.current(friendlyError(err, '加载日程失败'))
      })
      .finally(() => {
        if (!cancelled) setEventsLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [range.start.getTime(), range.end.getTime(), eventsRefresh])

  useEffect(() => {
    let cancelled = false
    setTodosLoading(true)
    api
      .listTodos()
      .then((list) => {
        if (!cancelled) setTodos(Array.isArray(list) ? list : [])
      })
      .catch((err) => {
        if (!cancelled) notifyRef.current(friendlyError(err, '加载待办失败'))
      })
      .finally(() => {
        if (!cancelled) setTodosLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [todosRefresh])

  useEffect(() => {
    return realtime.addListener((ev) => {
      if (ev.type === 'calendar.changed') setEventsRefresh((v) => v + 1)
      else if (ev.type === 'todo.changed') setTodosRefresh((v) => v + 1)
    })
  }, [])

  useEffect(() => {
    if (!focusRequest) return
    setMode('calendar')
    if (focusRequest.startAt) {
      const d = new Date(focusRequest.startAt)
      if (!Number.isNaN(d.getTime())) setAnchorKey(dateKey(d))
    }
    setPendingOpenEventId(focusRequest.id)
    onFocusHandled?.()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusRequest?.id])

  useEffect(() => {
    if (!pendingOpenEventId || eventsLoading) return
    const found = events.find((e) => e.id === pendingOpenEventId)
    if (found) {
      openEvent(found)
      setPendingOpenEventId(null)
    } else if (events.length > 0) {
      setPendingOpenEventId(null)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingOpenEventId, events, eventsLoading])

  useEffect(() => {
    if (mode !== 'calendar' || eventsLoading) return
    const el = timeScrollRef.current
    if (el) el.scrollTop = 8 * HOUR_HEIGHT
  }, [view, mode, anchorKey, eventsLoading])

  function refreshEvents() {
    setEventsRefresh((v) => v + 1)
  }
  function refreshTodos() {
    setTodosRefresh((v) => v + 1)
  }

  function openEvent(ev: CalendarEvent) {
    setEventModal({ event: ev, readOnly: !ev.can_edit, key: Date.now() })
  }
  function openCreateEvent(day?: Date, hour?: number) {
    setEventModal({ readOnly: false, day, hour, key: Date.now() })
  }

  function shiftPeriod(dir: number) {
    if (view === 'day') setAnchorKey(dateKey(addDays(anchorDate, dir)))
    else if (view === 'week') setAnchorKey(dateKey(addDays(anchorDate, dir * 7)))
    else setAnchorKey(dateKey(addMonths(anchorDate, dir)))
  }

  const eventsByDay = useMemo(() => {
    const map = new Map<string, CalendarEvent[]>()
    for (const ev of events) {
      for (const day of eventDays(ev, range.start, range.end)) {
        const key = dateKey(day)
        const list = map.get(key) || []
        list.push(ev)
        map.set(key, list)
      }
    }
    for (const list of map.values()) {
      list.sort((a, b) => {
        if (a.all_day !== b.all_day) return a.all_day ? -1 : 1
        return new Date(a.start_at).getTime() - new Date(b.start_at).getTime()
      })
    }
    return map
  }, [events, range.start.getTime(), range.end.getTime()])

  const days = useMemo(() => {
    if (view === 'month') {
      const monthStart = new Date(anchorDate.getFullYear(), anchorDate.getMonth(), 1)
      const start = startOfWeek(monthStart)
      return Array.from({ length: 42 }, (_, i) => addDays(start, i))
    }
    if (view === 'week') {
      const start = startOfWeek(anchorDate)
      return Array.from({ length: 7 }, (_, i) => addDays(start, i))
    }
    return [startOfDay(anchorDate)]
  }, [view, anchorKey])

  const rangeLabel = useMemo(() => {
    if (view === 'month') return `${anchorDate.getFullYear()}年${anchorDate.getMonth() + 1}月`
    if (view === 'day') {
      const w = '日一二三四五六'[anchorDate.getDay()]
      return `${anchorDate.getFullYear()}年${anchorDate.getMonth() + 1}月${anchorDate.getDate()}日 周${w}`
    }
    const start = days[0]
    const end = days[days.length - 1]
    if (start.getFullYear() === end.getFullYear()) {
      return `${start.getFullYear()}年${start.getMonth() + 1}月${start.getDate()}日 - ${end.getMonth() + 1}月${end.getDate()}日`
    }
    return `${start.getFullYear()}年${start.getMonth() + 1}月${start.getDate()}日 - ${end.getFullYear()}年${end.getMonth() + 1}月${end.getDate()}日`
  }, [view, anchorKey, days])

  const assignedTodos = useMemo(() => todos.filter((t) => t.status === 'open' && t.assignee_id === me.id), [todos, me.id])
  const createdTodos = useMemo(() => todos.filter((t) => t.status === 'open' && t.created_by === me.id), [todos, me.id])
  const doneTodos = useMemo(() => todos.filter((t) => t.status === 'done'), [todos])
  const visibleTodos = todoFilter === 'assigned' ? assignedTodos : todoFilter === 'created' ? createdTodos : doneTodos
  const filterTitle = todoFilter === 'assigned' ? '我的待办' : todoFilter === 'created' ? '我创建的' : '已完成'

  async function toggleTodo(t: Todo) {
    try {
      const next = t.status === 'done' ? 'open' : 'done'
      await api.updateTodo(t.id, { status: next })
      notify(next === 'done' ? '待办已完成' : '待办已恢复')
      refreshTodos()
    } catch (err) {
      notify(friendlyError(err, '更新待办失败'))
    }
  }

  const selectedDayEvents = eventsByDay.get(anchorKey) || []
  const todayEvents = eventsByDay.get(todayKey) || []

  return (
    <section className="calendar-view">
      <header className="cal-topbar">
        <div className="cal-topbar-left">
          <span className="cal-page-title">日历</span>
          <div className="cal-mode-tabs">
            <button type="button" className={mode === 'calendar' ? 'active' : ''} onClick={() => setMode('calendar')}>
              日历
            </button>
            <button type="button" className={mode === 'todos' ? 'active' : ''} onClick={() => setMode('todos')}>
              待办
            </button>
          </div>
        </div>
        <div className="cal-topbar-right">
          {mode === 'calendar' ? (
            <button type="button" className="btn btn-primary cal-create-btn" onClick={() => openCreateEvent()}>
              + 创建日程
            </button>
          ) : (
            <button type="button" className="btn btn-primary cal-create-btn" onClick={() => setTodoModal({ key: Date.now() })}>
              + 新建待办
            </button>
          )}
        </div>
      </header>

      {mode === 'calendar' ? (
        <div className="cal-layout">
          <aside className="cal-side">
            <MiniCalendar
              anchor={anchorDate}
              anchorKey={anchorKey}
              todayKey={todayKey}
              eventsByDay={eventsByDay}
              onSelect={(d) => setAnchorKey(dateKey(d))}
              onShiftMonth={(delta) => setAnchorKey(dateKey(new Date(anchorDate.getFullYear(), anchorDate.getMonth() + delta, 1)))}
            />
            <div className="cal-side-section">
              <div className="cal-side-heading">{anchorKey === todayKey ? '今日日程' : `${anchorDate.getMonth() + 1}月${anchorDate.getDate()}日日程`}</div>
              {selectedDayEvents.length === 0 ? (
                <div className="cal-side-empty">暂无日程</div>
              ) : (
                <div className="cal-side-events">
                  {selectedDayEvents.map((ev) => (
                    <button type="button" key={ev.id} className={`cal-side-event cal-color-${ev.color}`} onClick={() => openEvent(ev)}>
                      <span className="cal-side-event-dot" />
                      <span className="cal-side-event-body">
                        <span className="cal-side-event-time">{ev.all_day ? '全天' : fmtClock(new Date(ev.start_at))}</span>
                        <span className="cal-side-event-title">{ev.title}</span>
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>
            {todayEvents.length > 0 && anchorKey !== todayKey && (
              <div className="cal-side-section">
                <div className="cal-side-heading">今日日程</div>
                <div className="cal-side-events">
                  {todayEvents.map((ev) => (
                    <button type="button" key={ev.id} className={`cal-side-event cal-color-${ev.color}`} onClick={() => openEvent(ev)}>
                      <span className="cal-side-event-dot" />
                      <span className="cal-side-event-body">
                        <span className="cal-side-event-time">{ev.all_day ? '全天' : fmtClock(new Date(ev.start_at))}</span>
                        <span className="cal-side-event-title">{ev.title}</span>
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </aside>

          <div className="cal-main">
            <div className="cal-toolbar">
              <div className="cal-toolbar-left">
                <button
                  type="button"
                  className="cal-today-btn"
                  onClick={() => {
                    const now = new Date()
                    setAnchorKey(dateKey(now))
                  }}
                >
                  今天
                </button>
                <div className="cal-nav-arrows">
                  <button type="button" title="上一页" onClick={() => shiftPeriod(-1)}>
                    ‹
                  </button>
                  <button type="button" title="下一页" onClick={() => shiftPeriod(1)}>
                    ›
                  </button>
                </div>
                <div className="cal-range-label">{rangeLabel}</div>
              </div>
              <div className="cal-view-switch">
                {(['day', 'week', 'month'] as CalView[]).map((v) => (
                  <button type="button" key={v} className={view === v ? 'active' : ''} onClick={() => setView(v)}>
                    {v === 'day' ? '日' : v === 'week' ? '周' : '月'}
                  </button>
                ))}
              </div>
            </div>
            <div className="cal-main-body">
              {eventsLoading && events.length === 0 ? (
                <div className="cal-loading">正在加载日程…</div>
              ) : view === 'month' ? (
                <MonthGrid
                  days={days}
                  month={anchorDate.getMonth()}
                  todayKey={todayKey}
                  selectedKey={anchorKey}
                  eventsByDay={eventsByDay}
                  onDayClick={(d) => {
                    setAnchorKey(dateKey(d))
                    openCreateEvent(d)
                  }}
                  onEventClick={openEvent}
                />
              ) : (
                <TimeGrid
                  days={days}
                  anchorKey={anchorKey}
                  todayKey={todayKey}
                  events={events}
                  eventsByDay={eventsByDay}
                  scrollRef={timeScrollRef}
                  onDayCreate={(d, hour) => openCreateEvent(d, hour)}
                  onEventClick={openEvent}
                />
              )}
            </div>
          </div>
        </div>
      ) : (
        <div className="cal-layout">
          <aside className="cal-side">
            <div className="cal-side-section cal-todo-filters">
              <div className="cal-side-heading">待办</div>
              <button type="button" className={todoFilter === 'assigned' ? 'active' : ''} onClick={() => setTodoFilter('assigned')}>
                <span>我的待办</span>
                <span className="cal-todo-count">{assignedTodos.length}</span>
              </button>
              <button type="button" className={todoFilter === 'created' ? 'active' : ''} onClick={() => setTodoFilter('created')}>
                <span>我创建的</span>
                <span className="cal-todo-count">{createdTodos.length}</span>
              </button>
              <button type="button" className={todoFilter === 'done' ? 'active' : ''} onClick={() => setTodoFilter('done')}>
                <span>已完成</span>
                <span className="cal-todo-count">{doneTodos.length}</span>
              </button>
            </div>
          </aside>
          <div className="cal-main">
            <div className="cal-toolbar">
              <div className="cal-toolbar-left">
                <div className="cal-range-label">
                  {filterTitle}
                  <span className="cal-todo-total">{visibleTodos.length} 项</span>
                </div>
              </div>
            </div>
            <div className="cal-main-body cal-todo-body">
              {todosLoading && todos.length === 0 ? (
                <div className="cal-loading">正在加载待办…</div>
              ) : visibleTodos.length === 0 ? (
                <div className="cal-todo-empty">
                  <div className="cal-todo-empty-title">暂无待办</div>
                  <button type="button" className="btn btn-primary" onClick={() => setTodoModal({ key: Date.now() })}>
                    新建待办
                  </button>
                </div>
              ) : (
                <div className="cal-todo-list">
                  {visibleTodos.map((t) => (
                    <TodoRow
                      key={t.id}
                      todo={t}
                      me={me}
                      onToggle={() => void toggleTodo(t)}
                      onEdit={() => setTodoModal({ todo: t, key: Date.now() })}
                      onOpenProfile={onOpenProfile}
                    />
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {eventModal && (
        <EventModal
          key={eventModal.key}
          event={eventModal.event}
          readOnly={eventModal.readOnly}
          day={eventModal.day}
          hour={eventModal.hour}
          me={me}
          orgMembers={orgMembers}
          notify={notify}
          onClose={() => setEventModal(null)}
          onSaved={refreshEvents}
        />
      )}
      {todoModal && (
        <TodoModal
          key={todoModal.key}
          todo={todoModal.todo}
          me={me}
          orgMembers={orgMembers}
          notify={notify}
          onClose={() => setTodoModal(null)}
          onSaved={refreshTodos}
        />
      )}
    </section>
  )
}

function MiniCalendar({
  anchor,
  anchorKey,
  todayKey,
  eventsByDay,
  onSelect,
  onShiftMonth,
}: {
  anchor: Date
  anchorKey: string
  todayKey: string
  eventsByDay: Map<string, CalendarEvent[]>
  onSelect: (d: Date) => void
  onShiftMonth: (delta: number) => void
}) {
  const monthStart = new Date(anchor.getFullYear(), anchor.getMonth(), 1)
  const gridStart = startOfWeek(monthStart)
  const days = Array.from({ length: 42 }, (_, i) => addDays(gridStart, i))
  return (
    <div className="cal-mini">
      <div className="cal-mini-head">
        <span>{anchor.getFullYear()}年{anchor.getMonth() + 1}月</span>
        <div className="cal-mini-arrows">
          <button type="button" title="上个月" onClick={() => onShiftMonth(-1)}>‹</button>
          <button type="button" title="下个月" onClick={() => onShiftMonth(1)}>›</button>
        </div>
      </div>
      <div className="cal-mini-weekdays">
        {WEEKDAYS.map((w) => (
          <span key={w}>{w}</span>
        ))}
      </div>
      <div className="cal-mini-grid">
        {days.map((d) => {
          const key = dateKey(d)
          const outside = d.getMonth() !== anchor.getMonth()
          const hasEvents = (eventsByDay.get(key) || []).length > 0
          return (
            <button
              type="button"
              key={key}
              className={`${outside ? 'outside' : ''}${key === todayKey ? ' today' : ''}${key === anchorKey ? ' selected' : ''}`}
              onClick={() => onSelect(d)}
            >
              <span>{d.getDate()}</span>
              {hasEvents && <i />}
            </button>
          )
        })}
      </div>
    </div>
  )
}

function MonthGrid({
  days,
  month,
  todayKey,
  selectedKey,
  eventsByDay,
  onDayClick,
  onEventClick,
}: {
  days: Date[]
  month: number
  todayKey: string
  selectedKey: string
  eventsByDay: Map<string, CalendarEvent[]>
  onDayClick: (d: Date) => void
  onEventClick: (ev: CalendarEvent) => void
}) {
  return (
    <div className="cal-month">
      <div className="cal-month-weekdays">
        {WEEKDAYS.map((w) => (
          <span key={w}>周{w}</span>
        ))}
      </div>
      <div className="cal-month-grid">
        {days.map((d) => {
          const key = dateKey(d)
          const list = eventsByDay.get(key) || []
          const shown = list.slice(0, 4)
          const outside = d.getMonth() !== month
          return (
            <div
              key={key}
              className={`cal-month-cell${outside ? ' outside' : ''}${key === todayKey ? ' today' : ''}${key === selectedKey ? ' selected' : ''}`}
              onClick={() => onDayClick(d)}
            >
              <div className="cal-month-date">
                <span>{d.getDate()}</span>
              </div>
              <div className="cal-month-events">
                {shown.map((ev) => (
                  <button
                    type="button"
                    key={ev.id}
                    className={`cal-month-event cal-color-${ev.color}`}
                    title={`${ev.all_day ? '全天' : fmtClock(new Date(ev.start_at))} ${ev.title}`}
                    onClick={(e) => {
                      e.stopPropagation()
                      onEventClick(ev)
                    }}
                  >
                    <span className="cal-month-event-time">{ev.all_day ? '全天' : fmtClock(new Date(ev.start_at))}</span>
                    <span className="cal-month-event-title">{ev.title}</span>
                  </button>
                ))}
                {list.length > shown.length && <span className="cal-month-more">+{list.length - shown.length} 更多</span>}
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}

interface TimedPosition {
  ev: CalendarEvent
  top: number
  height: number
  leftPct: number
  widthPct: number
}

function layoutTimedEvents(events: CalendarEvent[], day: Date): TimedPosition[] {
  const dayStart = startOfDay(day).getTime()
  const dayEnd = addDays(startOfDay(day), 1).getTime()
  type Item = { ev: CalendarEvent; startMin: number; endMin: number }
  const items: Item[] = []
  for (const ev of events) {
    if (ev.all_day) continue
    const s = new Date(ev.start_at).getTime()
    const e = new Date(ev.end_at).getTime()
    const os = Math.max(s, dayStart)
    const oe = Math.min(e, dayEnd)
    if (oe <= os) continue
    items.push({ ev, startMin: (os - dayStart) / 60000, endMin: (oe - dayStart) / 60000 })
  }
  items.sort((a, b) => a.startMin - b.startMin || b.endMin - a.endMin)
  const out: TimedPosition[] = []
  let cluster: Item[] = []
  let clusterEnd = -1
  const flush = () => {
    if (cluster.length === 0) return
    const laneEnds: number[] = []
    const assigned = cluster.map((it) => {
      let lane = laneEnds.findIndex((end) => end <= it.startMin)
      if (lane === -1) {
        lane = laneEnds.length
        laneEnds.push(it.endMin)
      } else {
        laneEnds[lane] = it.endMin
      }
      return { it, lane }
    })
    const lanes = Math.max(1, laneEnds.length)
    for (const { it, lane } of assigned) {
      out.push({
        ev: it.ev,
        top: (it.startMin / 60) * HOUR_HEIGHT,
        height: Math.max(22, ((it.endMin - it.startMin) / 60) * HOUR_HEIGHT - 2),
        leftPct: (lane / lanes) * 100,
        widthPct: 100 / lanes,
      })
    }
    cluster = []
    clusterEnd = -1
  }
  for (const it of items) {
    if (cluster.length > 0 && it.startMin >= clusterEnd) flush()
    cluster.push(it)
    clusterEnd = Math.max(clusterEnd, it.endMin)
  }
  flush()
  return out
}

function TimeGrid({
  days,
  anchorKey,
  todayKey,
  events,
  eventsByDay,
  scrollRef,
  onDayCreate,
  onEventClick,
}: {
  days: Date[]
  anchorKey: string
  todayKey: string
  events: CalendarEvent[]
  eventsByDay: Map<string, CalendarEvent[]>
  scrollRef: MutableRefObject<HTMLDivElement | null>
  onDayCreate: (d: Date, hour: number) => void
  onEventClick: (ev: CalendarEvent) => void
}) {
  const now = new Date()
  const nowMinutes = now.getHours() * 60 + now.getMinutes()
  return (
    <div className="cal-timegrid">
      <div className="cal-tg-head">
        <div className="cal-tg-gutter cal-tg-tz">{tzLabel()}</div>
        <div className="cal-tg-day-heads" style={{ gridTemplateColumns: `repeat(${days.length}, minmax(0, 1fr))` }}>
          {days.map((d) => {
            const key = dateKey(d)
            const isToday = key === todayKey
            return (
              <div key={key} className={`cal-tg-day-head${isToday ? ' today' : ''}`}>
                <span className="cal-tg-weekday">{['周日', '周一', '周二', '周三', '周四', '周五', '周六'][d.getDay()]}</span>
                <span className="cal-tg-date">{d.getMonth() + 1}月{d.getDate()}日</span>
              </div>
            )
          })}
        </div>
      </div>
      <div className="cal-tg-allday">
        <div className="cal-tg-gutter cal-tg-allday-label">全天</div>
        <div className="cal-tg-allday-cols" style={{ gridTemplateColumns: `repeat(${days.length}, minmax(0, 1fr))` }}>
          {days.map((d) => {
            const key = dateKey(d)
            const allDay = (eventsByDay.get(key) || []).filter((ev) => ev.all_day)
            return (
              <div key={key} className="cal-tg-allday-col">
                {allDay.map((ev) => (
                  <button
                    type="button"
                    key={ev.id}
                    className={`cal-tg-allday-chip cal-color-${ev.color}`}
                    onClick={() => onEventClick(ev)}
                    title={ev.title}
                  >
                    {ev.title}
                  </button>
                ))}
              </div>
            )
          })}
        </div>
      </div>
      <div className="cal-tg-scroll" ref={scrollRef}>
        <div className="cal-tg-body" style={{ height: 24 * HOUR_HEIGHT }}>
          <div className="cal-tg-times">
            {Array.from({ length: 24 }, (_, h) => (
              <span key={h} style={{ top: h * HOUR_HEIGHT }}>
                {String(h).padStart(2, '0')}:00
              </span>
            ))}
          </div>
          <div className="cal-tg-cols" style={{ gridTemplateColumns: `repeat(${days.length}, minmax(0, 1fr))` }}>
            {days.map((d) => {
              const key = dateKey(d)
              const dayEvents = events.filter((ev) => rangesOverlapDay(ev, d))
              const positioned = layoutTimedEvents(dayEvents, d)
              const isToday = key === todayKey
              return (
                <div
                  key={key}
                  className={`cal-tg-col${isToday ? ' today' : ''}${key === anchorKey && days.length === 1 ? ' single' : ''}`}
                  onClick={(e) => {
                    const target = e.target as HTMLElement
                    if (target.closest('.cal-tg-event')) return
                    const rect = e.currentTarget.getBoundingClientRect()
                    const y = e.clientY - rect.top
                    const hour = Math.min(23, Math.max(0, Math.floor(y / HOUR_HEIGHT)))
                    onDayCreate(d, hour)
                  }}
                >
                  {isToday && days.length > 1 && (
                    <div className="cal-tg-now" style={{ top: (nowMinutes / 60) * HOUR_HEIGHT }}>
                      <i />
                    </div>
                  )}
                  {positioned.map(({ ev, top, height, leftPct, widthPct }) => (
                    <button
                      type="button"
                      key={ev.id}
                      className={`cal-tg-event cal-color-${ev.color}`}
                      style={{
                        top,
                        height,
                        left: `calc(${leftPct}% + 2px)`,
                        width: `calc(${widthPct}% - 4px)`,
                      }}
                      onClick={(e) => {
                        e.stopPropagation()
                        onEventClick(ev)
                      }}
                      title={`${ev.title} · ${fmtEventRange(ev)}${ev.location ? ` · ${ev.location}` : ''}`}
                    >
                      <span className="cal-tg-event-title">{ev.title}</span>
                      {height >= 36 && <span className="cal-tg-event-time">{fmtClock(new Date(ev.start_at))}</span>}
                    </button>
                  ))}
                </div>
              )
            })}
          </div>
        </div>
      </div>
    </div>
  )
}

function EventModal({
  event,
  readOnly,
  day,
  hour,
  me,
  orgMembers,
  notify,
  onClose,
  onSaved,
}: {
  event?: CalendarEvent
  readOnly: boolean
  day?: Date
  hour?: number
  me: User
  orgMembers: OrgMember[]
  notify: (msg: string) => void
  onClose: () => void
  onSaved: () => void
}) {
  const [draft, setDraft] = useState<EventDraft>(() => (event ? draftFromEvent(event) : draftForNew(day, hour)))
  const [pickerOpen, setPickerOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const selectedMembers = useMemo(
    () => draft.participantIds.map((id) => orgMembers.find((m) => m.id === id)).filter((m): m is OrgMember => !!m),
    [draft.participantIds, orgMembers],
  )
  const reminderOptions = useMemo(() => {
    if (REMINDER_OPTIONS.some((o) => o.value === draft.reminder)) return REMINDER_OPTIONS
    return [...REMINDER_OPTIONS, { value: draft.reminder, label: fmtReminderLabel(draft.reminder) }].sort((a, b) => a.value - b.value)
  }, [draft.reminder])

  function setAllDay(checked: boolean) {
    setDraft((d) => {
      if (checked) {
        const s = d.startLocal.slice(0, 10)
        const e = d.endLocal.slice(0, 10)
        return { ...d, allDay: true, startLocal: s, endLocal: e && e >= s ? e : s }
      }
      const sDate = d.startLocal.slice(0, 10)
      const eDate = d.endLocal.slice(0, 10) || sDate
      return { ...d, allDay: false, startLocal: `${sDate}T09:00`, endLocal: `${eDate}T10:00` }
    })
  }

  async function save() {
    if (busy) return
    setError('')
    const title = draft.title.trim()
    if (!title) {
      setError('请输入主题')
      return
    }
    let startIso = ''
    let endIso = ''
    try {
      if (draft.allDay) {
        const startD = new Date(`${draft.startLocal}T00:00:00`)
        const endD = new Date(`${draft.endLocal}T23:59:59`)
        if (Number.isNaN(startD.getTime()) || Number.isNaN(endD.getTime())) throw new Error('日期无效')
        if (endD.getTime() < startD.getTime()) throw new Error('结束日期不能早于开始日期')
        startIso = startD.toISOString()
        endIso = endD.toISOString()
      } else {
        const startD = new Date(draft.startLocal)
        const endD = new Date(draft.endLocal)
        if (Number.isNaN(startD.getTime()) || Number.isNaN(endD.getTime())) throw new Error('时间无效')
        if (endD.getTime() <= startD.getTime()) throw new Error('结束时间必须晚于开始时间')
        startIso = startD.toISOString()
        endIso = endD.toISOString()
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '时间无效')
      return
    }
    const payload: CalendarEventInput = {
      title,
      description: draft.description.trim(),
      location: draft.location.trim(),
      start_at: startIso,
      end_at: endIso,
      all_day: draft.allDay,
      reminder_minutes: draft.reminder,
      color: draft.color,
      participant_ids: draft.participantIds,
    }
    setBusy(true)
    try {
      if (event) await api.updateCalendarEvent(event.id, payload)
      else await api.createCalendarEvent(payload)
      notify(event ? '日程已更新' : '日程已创建')
      onSaved()
      onClose()
    } catch (err) {
      setError(friendlyError(err, '保存日程失败'))
      setBusy(false)
    }
  }

  async function remove() {
    if (!event || busy) return
    if (!window.confirm('确定删除这个日程吗？')) return
    setBusy(true)
    setError('')
    try {
      await api.deleteCalendarEvent(event.id)
      notify('日程已删除')
      onSaved()
      onClose()
    } catch (err) {
      setError(friendlyError(err, '删除日程失败'))
      setBusy(false)
    }
  }

  if (readOnly && event) {
    return (
      <div className="modal-backdrop" onClick={onClose}>
        <div className="modal cal-event-modal" onClick={(e) => e.stopPropagation()}>
          <div className="cal-modal-head">
            <div className="cal-modal-title-row">
              <span className={`cal-color-dot cal-color-${event.color}`} />
              <h2>{event.title}</h2>
              <span className="cal-readonly-badge">只读</span>
            </div>
            <button type="button" className="cal-modal-close" onClick={onClose} title="关闭">×</button>
          </div>
          <div className="cal-detail-list">
            <div className="cal-detail-row">
              <span className="cal-detail-icon">🕒</span>
              <span>{fmtEventRange(event)}</span>
            </div>
            {event.reminder_minutes >= 0 && (
              <div className="cal-detail-row">
                <span className="cal-detail-icon">🔔</span>
                <span>{fmtReminderLabel(event.reminder_minutes)}</span>
              </div>
            )}
            {event.location && (
              <div className="cal-detail-row">
                <span className="cal-detail-icon">📍</span>
                <span>{event.location}</span>
              </div>
            )}
            <div className="cal-detail-row">
              <span className="cal-detail-icon">👤</span>
              <span>{event.creator?.display_name || '创建人'}{event.participants.length > 0 ? ` · ${event.participants.length + 1} 人` : ''}</span>
            </div>
            {event.participants.length > 0 && (
              <div className="cal-detail-row cal-detail-people">
                <span className="cal-detail-icon">👥</span>
                <div className="cal-participant-list">
                  {event.participants.map((p) => (
                    <span className="cal-participant-chip" key={p.id}>
                      <Avatar name={p.display_name} color={p.avatar_color} size={22} />
                      {p.display_name}
                    </span>
                  ))}
                </div>
              </div>
            )}
            {event.description && (
              <div className="cal-detail-row cal-detail-desc">
                <span className="cal-detail-icon">📝</span>
                <span>{event.description}</span>
              </div>
            )}
          </div>
          <div className="cal-modal-actions">
            <button type="button" className="btn btn-primary" onClick={onClose}>关闭</button>
          </div>
        </div>
      </div>
    )
  }

  return (
    <>
      <div className="modal-backdrop" onClick={onClose}>
        <div className="modal cal-event-modal" onClick={(e) => e.stopPropagation()}>
          <div className="cal-modal-head">
            <div className="cal-modal-title-row">
              {event && <span className={`cal-color-dot cal-color-${draft.color}`} />}
              <h2>{event ? '编辑日程' : '创建日程'}</h2>
            </div>
            <button type="button" className="cal-modal-close" onClick={onClose} title="关闭">×</button>
          </div>
          <div className="cal-event-form">
            <input
              className="cal-title-input"
              value={draft.title}
              onChange={(e) => setDraft((d) => ({ ...d, title: e.target.value }))}
              placeholder="添加主题"
              maxLength={120}
              autoFocus
            />
            <div className="cal-form-row cal-form-people">
              <span className="cal-form-icon">👥</span>
              <div className="cal-form-people-body">
                <div className="cal-participant-list">
                  <span className="cal-participant-chip cal-participant-self">
                    <Avatar name={me.display_name} color={me.avatar_color} size={22} />
                    {me.display_name}
                  </span>
                  {selectedMembers.map((m) => (
                    <span className="cal-participant-chip" key={m.id}>
                      <Avatar name={m.display_name} color={m.avatar_color} size={22} />
                      {m.display_name}
                      <button
                        type="button"
                        className="cal-chip-remove"
                        title="移除"
                        onClick={() => setDraft((d) => ({ ...d, participantIds: d.participantIds.filter((id) => id !== m.id) }))}
                      >
                        ×
                      </button>
                    </span>
                  ))}
                  <button type="button" className="cal-add-people-btn" onClick={() => setPickerOpen(true)}>
                    + 添加参与人
                  </button>
                </div>
              </div>
            </div>

            <div className="cal-form-row">
              <span className="cal-form-icon">🕒</span>
              <div className="cal-form-field">
                <div className="cal-time-inputs">
                  <input
                    type={draft.allDay ? 'date' : 'datetime-local'}
                    value={draft.startLocal}
                    onChange={(e) => setDraft((d) => ({ ...d, startLocal: e.target.value }))}
                  />
                  <span className="cal-time-sep">—</span>
                  <input
                    type={draft.allDay ? 'date' : 'datetime-local'}
                    value={draft.endLocal}
                    onChange={(e) => setDraft((d) => ({ ...d, endLocal: e.target.value }))}
                  />
                </div>
                <label className="cal-check-label">
                  <input type="checkbox" checked={draft.allDay} onChange={(e) => setAllDay(e.target.checked)} />
                  <span>全天</span>
                </label>
              </div>
            </div>

            <div className="cal-form-row">
              <span className="cal-form-icon">🔔</span>
              <div className="cal-form-field">
                <select value={draft.reminder} onChange={(e) => setDraft((d) => ({ ...d, reminder: Number(e.target.value) }))}>
                  {reminderOptions.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="cal-form-row">
              <span className="cal-form-icon">📍</span>
              <div className="cal-form-field">
                <input
                  value={draft.location}
                  onChange={(e) => setDraft((d) => ({ ...d, location: e.target.value }))}
                  placeholder="添加地点"
                  maxLength={200}
                />
              </div>
            </div>

            <div className="cal-form-row">
              <span className="cal-form-icon">📝</span>
              <div className="cal-form-field">
                <textarea
                  value={draft.description}
                  onChange={(e) => setDraft((d) => ({ ...d, description: e.target.value }))}
                  placeholder="添加简述"
                  rows={3}
                  maxLength={2000}
                />
              </div>
            </div>

            <div className="cal-form-row">
              <span className="cal-form-icon">🎨</span>
              <div className="cal-form-field cal-color-picker">
                {COLORS.map((c) => (
                  <button
                    type="button"
                    key={c}
                    title={COLOR_LABELS[c]}
                    className={`cal-color-dot cal-color-${c}${draft.color === c ? ' selected' : ''}`}
                    onClick={() => setDraft((d) => ({ ...d, color: c }))}
                  />
                ))}
              </div>
            </div>
            {error && <div className="cal-form-error">{error}</div>}
          </div>
          <div className="cal-modal-actions">
            {event && <button type="button" className="btn btn-ghost cal-delete-btn" onClick={() => void remove()} disabled={busy}>删除</button>}
            <span className="cal-modal-actions-spacer" />
            <button type="button" className="btn btn-ghost" onClick={onClose}>取消</button>
            <button type="button" className="btn btn-primary" onClick={() => void save()} disabled={busy}>
              {busy ? '保存中…' : '保存'}
            </button>
          </div>
        </div>
      </div>
      {pickerOpen && (
        <MemberPickerModal
          title="添加参与人"
          members={orgMembers}
          excludeIds={[me.id, ...draft.participantIds]}
          confirmLabel="添加"
          onClose={() => setPickerOpen(false)}
          onSubmit={async (ids) => {
            setDraft((d) => ({ ...d, participantIds: Array.from(new Set([...d.participantIds, ...ids])) }))
          }}
        />
      )}
    </>
  )
}

function TodoRow({
  todo,
  me,
  onToggle,
  onEdit,
  onOpenProfile,
}: {
  todo: Todo
  me: User
  onToggle: () => void
  onEdit: () => void
  onOpenProfile?: (userId: string) => void
}) {
  const due = todo.due_at ? new Date(todo.due_at) : null
  const overdue = !!due && todo.status === 'open' && due.getTime() < Date.now()
  const dueText = due ? (todo.due_all_day ? `${due.getFullYear() !== new Date().getFullYear() ? `${due.getFullYear()}年` : ''}${due.getMonth() + 1}月${due.getDate()}日` : `${due.getMonth() + 1}月${due.getDate()}日 ${fmtClock(due)}`) : ''
  return (
    <div className={`cal-todo-row${todo.status === 'done' ? ' done' : ''}`}>
      <button
        type="button"
        className={`cal-todo-check${todo.status === 'done' ? ' checked' : ''}`}
        onClick={onToggle}
        disabled={!todo.can_complete}
        title={todo.status === 'done' ? '恢复待办' : '完成待办'}
      >
        {todo.status === 'done' ? '✓' : ''}
      </button>
      <div
        className={`cal-todo-main${todo.can_edit ? ' editable' : ''}`}
        onClick={() => todo.can_edit && onEdit()}
      >
        <div className="cal-todo-title-line">
          {todo.priority === 'high' && <span className="cal-priority-dot high" title="高优先级" />}
          {todo.priority === 'low' && <span className="cal-priority-dot low" title="低优先级" />}
          <span className="cal-todo-title">{todo.title}</span>
        </div>
        {todo.description && <div className="cal-todo-desc">{todo.description}</div>}
        <div className="cal-todo-meta">
          {due && <span className={`cal-todo-due${overdue ? ' overdue' : ''}`}>{overdue ? '已逾期 · ' : ''}{dueText}</span>}
          {todo.assignee && (
            <button
              type="button"
              className="cal-todo-person"
              onClick={(e) => {
                e.stopPropagation()
                if (todo.assignee) onOpenProfile?.(todo.assignee.id)
              }}
            >
              <Avatar name={todo.assignee.display_name} color={todo.assignee.avatar_color} size={18} />
              <span>{todo.assignee.id === me.id ? '我' : todo.assignee.display_name}</span>
            </button>
          )}
          {!todo.assignee && <span className="cal-todo-unassigned">未分配</span>}
          {todo.creator && todo.assignee_id && todo.creator.id !== todo.assignee_id && (
            <span className="cal-todo-creator">由 {todo.creator.display_name} 创建</span>
          )}
        </div>
      </div>
      {todo.can_edit && (
        <button type="button" className="cal-todo-edit" onClick={onEdit} title="编辑待办">
          ✎
        </button>
      )}
    </div>
  )
}

function TodoModal({
  todo,
  me,
  orgMembers,
  notify,
  onClose,
  onSaved,
}: {
  todo?: Todo
  me: User
  orgMembers: OrgMember[]
  notify: (msg: string) => void
  onClose: () => void
  onSaved: () => void
}) {
  const [title, setTitle] = useState(todo?.title || '')
  const [description, setDescription] = useState(todo?.description || '')
  const [assigneeId, setAssigneeId] = useState(todo ? todo.assignee_id || '' : me.id)
  const [dueDate, setDueDate] = useState(() => {
    if (!todo?.due_at) return ''
    return toDateInput(new Date(todo.due_at))
  })
  const [dueTime, setDueTime] = useState(() => {
    if (!todo?.due_at || todo.due_all_day) return ''
    return fmtClock(new Date(todo.due_at))
  })
  const [priority, setPriority] = useState(todo?.priority || 'normal')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function save() {
    if (busy) return
    setError('')
    if (!title.trim()) {
      setError('请输入待办标题')
      return
    }
    let dueAt = ''
    let dueAllDay = false
    if (dueDate) {
      if (dueTime) {
        const d = new Date(`${dueDate}T${dueTime}:00`)
        if (Number.isNaN(d.getTime())) {
          setError('截止时间无效')
          return
        }
        dueAt = d.toISOString()
      } else {
        const d = new Date(`${dueDate}T23:59:59`)
        if (Number.isNaN(d.getTime())) {
          setError('截止日期无效')
          return
        }
        dueAt = d.toISOString()
        dueAllDay = true
      }
    }
    const payload: TodoInput = {
      title: title.trim(),
      description: description.trim(),
      assignee_id: assigneeId,
      due_at: dueAt,
      due_all_day: dueAllDay,
      priority,
    }
    setBusy(true)
    try {
      if (todo) await api.updateTodo(todo.id, payload)
      else await api.createTodo(payload)
      notify(todo ? '待办已更新' : '待办已创建')
      onSaved()
      onClose()
    } catch (err) {
      setError(friendlyError(err, '保存待办失败'))
      setBusy(false)
    }
  }

  async function remove() {
    if (!todo || busy) return
    if (!window.confirm('确定删除这个待办吗？')) return
    setBusy(true)
    setError('')
    try {
      await api.deleteTodo(todo.id)
      notify('待办已删除')
      onSaved()
      onClose()
    } catch (err) {
      setError(friendlyError(err, '删除待办失败'))
      setBusy(false)
    }
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal cal-todo-modal" onClick={(e) => e.stopPropagation()}>
        <div className="cal-modal-head">
          <div className="cal-modal-title-row">
            <h2>{todo ? '编辑待办' : '新建待办'}</h2>
          </div>
          <button type="button" className="cal-modal-close" onClick={onClose} title="关闭">×</button>
        </div>
        <div className="cal-event-form">
          <input
            className="cal-title-input"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="待办标题"
            maxLength={120}
            autoFocus
          />
          <div className="cal-form-row">
            <span className="cal-form-icon">👤</span>
            <div className="cal-form-field">
              <select value={assigneeId} onChange={(e) => setAssigneeId(e.target.value)}>
                <option value="">未分配</option>
                {orgMembers.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.display_name}{m.id === me.id ? '（我）' : ''}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <div className="cal-form-row">
            <span className="cal-form-icon">📅</span>
            <div className="cal-form-field">
              <div className="cal-time-inputs">
                <input type="date" value={dueDate} onChange={(e) => setDueDate(e.target.value)} />
                <input type="time" value={dueTime} onChange={(e) => setDueTime(e.target.value)} disabled={!dueDate} title="不填时间则按全天处理" />
              </div>
            </div>
          </div>
          <div className="cal-form-row">
            <span className="cal-form-icon">⚑</span>
            <div className="cal-form-field">
              <select value={priority} onChange={(e) => setPriority(e.target.value)}>
                <option value="low">低优先级</option>
                <option value="normal">普通优先级</option>
                <option value="high">高优先级</option>
              </select>
            </div>
          </div>
          <div className="cal-form-row">
            <span className="cal-form-icon">📝</span>
            <div className="cal-form-field">
              <textarea value={description} onChange={(e) => setDescription(e.target.value)} placeholder="添加简述" rows={3} maxLength={2000} />
            </div>
          </div>
          {error && <div className="cal-form-error">{error}</div>}
        </div>
        <div className="cal-modal-actions">
          {todo && <button type="button" className="btn btn-ghost cal-delete-btn" onClick={() => void remove()} disabled={busy}>删除</button>}
          <span className="cal-modal-actions-spacer" />
          <button type="button" className="btn btn-ghost" onClick={onClose}>取消</button>
          <button type="button" className="btn btn-primary" onClick={() => void save()} disabled={busy}>
            {busy ? '保存中…' : '保存'}
          </button>
        </div>
      </div>
    </div>
  )
}
