import { useEffect, useRef, useState } from 'react'
import { api } from './api'
import { friendlyError } from './errors'
import { realtime } from './realtime'
import type { MeetingTodoDraft, MeetingTodoDraftsResponse, OrgMember } from './types'

interface Props {
  meetingId: string
  orgMembers: OrgMember[]
  notify: (msg: string) => void
}

function pad2(n: number) {
  return String(n).padStart(2, '0')
}

function isoDatePart(iso: string | null) {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

function isoTimePart(iso: string | null, allDay: boolean) {
  if (!iso || allDay) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

function applyDateTime(d: MeetingTodoDraft, dateStr: string, timeStr: string): MeetingTodoDraft {
  if (!dateStr) {
    return { ...d, start_at: null, end_at: null, all_day: false, include_calendar: false }
  }
  if (!timeStr) {
    const s = new Date(`${dateStr}T00:00:00`)
    const e = new Date(`${dateStr}T23:59:59`)
    return { ...d, start_at: s.toISOString(), end_at: e.toISOString(), all_day: true }
  }
  let duration = 60 * 60 * 1000
  if (!d.all_day && d.start_at && d.end_at) {
    const prev = new Date(d.end_at).getTime() - new Date(d.start_at).getTime()
    if (prev > 0 && prev <= 8 * 60 * 60 * 1000) duration = prev
  }
  const s = new Date(`${dateStr}T${timeStr}:00`)
  const e = new Date(s.getTime() + duration)
  return { ...d, start_at: s.toISOString(), end_at: e.toISOString(), all_day: false }
}

function draftPayload(d: MeetingTodoDraft) {
  return {
    title: d.title,
    description: d.description || '',
    location: d.location || '',
    assignee_id: d.assignee_id || '',
    start_at: d.start_at || '',
    end_at: d.end_at || '',
    all_day: d.all_day,
    include_calendar: d.include_calendar && !!d.start_at && !!d.end_at,
  }
}

export function MeetingTodoPanel({ meetingId, orgMembers, notify }: Props) {
  const [data, setData] = useState<MeetingTodoDraftsResponse | null>(null)
  const [drafts, setDrafts] = useState<MeetingTodoDraft[]>([])
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const snapshotRef = useRef<Record<string, string>>({})
  const refreshRef = useRef<(silent?: boolean) => Promise<void>>(async () => {})

  function applyResponse(res: MeetingTodoDraftsResponse) {
    setData(res)
    setDrafts(res.drafts || [])
    const snaps: Record<string, string> = {}
    for (const d of res.drafts || []) snaps[d.id] = JSON.stringify(draftPayload(d))
    snapshotRef.current = snaps
    setSelected(new Set((res.drafts || []).filter((d) => d.state === 'pending').map((d) => d.id)))
  }

  async function refresh(silent = false) {
    try {
      const res = await api.getMeetingTodoDrafts(meetingId)
      applyResponse(res)
    } catch (err) {
      if (!silent) notify(friendlyError(err, '加载候选待办失败'))
    }
  }
  refreshRef.current = refresh

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const res = await api.getMeetingTodoDrafts(meetingId)
        if (!cancelled) applyResponse(res)
      } catch (err) {
        if (!cancelled) notify(friendlyError(err, '加载候选待办失败'))
      }
    })()
    const off = realtime.addListener((ev) => {
      if (ev.type === 'meeting.todo_drafts' && ev.data?.meeting_id === meetingId) {
        void refreshRef.current(true)
      }
    })
    return () => {
      cancelled = true
      off()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [meetingId])

  useEffect(() => {
    if (!data || data.status !== 'running') return
    const timer = window.setInterval(() => {
      void refreshRef.current(true)
    }, 1500)
    return () => window.clearInterval(timer)
  }, [data?.status])

  async function saveNow(d: MeetingTodoDraft) {
    const payload = draftPayload(d)
    const serialized = JSON.stringify(payload)
    if (snapshotRef.current[d.id] === serialized) return
    try {
      await api.updateMeetingTodoDraft(meetingId, d.id, payload)
      snapshotRef.current[d.id] = serialized
    } catch (err) {
      notify(friendlyError(err, '保存候选待办失败'))
    }
  }

  function patchDraft(id: string, patch: Partial<MeetingTodoDraft>) {
    setDrafts((prev) => prev.map((d) => (d.id === id ? { ...d, ...patch } : d)))
  }

  function changeAndSave(d: MeetingTodoDraft, patch: Partial<MeetingTodoDraft>) {
    const next = { ...d, ...patch }
    patchDraft(d.id, patch)
    void saveNow(next)
  }

  async function removeDraft(d: MeetingTodoDraft) {
    if (busy) return
    if (!window.confirm(`删除候选待办「${d.title}」？`)) return
    setBusy(true)
    setError('')
    try {
      await api.deleteMeetingTodoDraft(meetingId, d.id)
      delete snapshotRef.current[d.id]
      setDrafts((prev) => prev.filter((x) => x.id !== d.id))
      setSelected((prev) => {
        const next = new Set(prev)
        next.delete(d.id)
        return next
      })
    } catch (err) {
      setError(friendlyError(err, '删除候选待办失败'))
    } finally {
      setBusy(false)
    }
  }

  async function confirmSelected() {
    if (busy || selected.size === 0) return
    const targets = drafts.filter((d) => d.state === 'pending' && selected.has(d.id))
    if (targets.length === 0) return
    setBusy(true)
    setError('')
    try {
      for (const d of targets) {
        const payload = draftPayload(d)
        await api.updateMeetingTodoDraft(meetingId, d.id, payload)
        snapshotRef.current[d.id] = JSON.stringify(payload)
      }
      const res = await api.confirmMeetingTodoDrafts(meetingId, targets.map((d) => d.id))
      notify(`已同步 ${res.confirmed} 条待办`)
      await refresh(true)
    } catch (err) {
      setError(friendlyError(err, '确认待办失败'))
    } finally {
      setBusy(false)
    }
  }

  async function triggerExtract() {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await api.extractMeetingTodoDrafts(meetingId)
      setData((prev) => (prev ? { ...prev, status: 'running', error: '' } : prev))
      await refresh(true)
    } catch (err) {
      setError(friendlyError(err, '识别待办失败'))
    } finally {
      setBusy(false)
    }
  }

  if (!data || !data.can_manage) return null
  const pending = drafts.filter((d) => d.state === 'pending')
  const confirmed = drafts.filter((d) => d.state === 'confirmed')

  if (data.status === 'running') {
    return (
      <div className="meeting-todo-panel">
        <div className="meeting-todo-head">
          <div className="meeting-todo-head-title">
            <span className="meeting-todo-icon">📋</span>
            <span>会议待办</span>
          </div>
          <span className="meeting-todo-hint">正在识别待办…</span>
        </div>
      </div>
    )
  }

  if (data.status === 'failed' || (!data.extracted && pending.length === 0 && confirmed.length === 0)) {
    return (
      <div className="meeting-todo-panel">
        <div className="meeting-todo-head">
          <div className="meeting-todo-head-title">
            <span className="meeting-todo-icon">📋</span>
            <span>会议待办</span>
          </div>
          <button type="button" className="btn btn-sm btn-ghost" disabled={busy} onClick={() => void triggerExtract()}>
            {data.status === 'failed' ? '重新识别' : '识别待办'}
          </button>
        </div>
        {error || data.error ? <div className="meeting-todo-error">{error || data.error}</div> : null}
      </div>
    )
  }

  if (pending.length === 0 && confirmed.length === 0) return null

  return (
    <div className="meeting-todo-panel">
      <div className="meeting-todo-head">
        <div className="meeting-todo-head-title">
          <span className="meeting-todo-icon">📋</span>
          <span>会议待办</span>
          {pending.length > 0 && <span className="meeting-todo-badge">{pending.length} 条待确认</span>}
          {pending.length === 0 && confirmed.length > 0 && <span className="meeting-todo-done-badge">已同步 {confirmed.length} 条</span>}
        </div>
        {pending.length > 0 && (
          <div className="meeting-todo-head-actions">
            <label className="meeting-todo-select-all">
              <input
                type="checkbox"
                checked={selected.size === pending.length && pending.length > 0}
                onChange={(e) => setSelected(e.target.checked ? new Set(pending.map((d) => d.id)) : new Set())}
              />
              <span>全选</span>
            </label>
            <button type="button" className="btn btn-primary btn-sm" disabled={busy || selected.size === 0} onClick={() => void confirmSelected()}>
              {busy ? '同步中…' : `确认并同步（${selected.size}）`}
            </button>
          </div>
        )}
      </div>

      {pending.length > 0 && (
        <div className="meeting-todo-list">
          {pending.map((d) => {
            const dateVal = isoDatePart(d.start_at)
            const timeVal = isoTimePart(d.start_at, d.all_day)
            return (
              <div className="meeting-todo-row" key={d.id}>
                <input
                  type="checkbox"
                  className="meeting-todo-check"
                  checked={selected.has(d.id)}
                  onChange={(e) => {
                    setSelected((prev) => {
                      const next = new Set(prev)
                      if (e.target.checked) next.add(d.id)
                      else next.delete(d.id)
                      return next
                    })
                  }}
                />
                <div className="meeting-todo-row-body">
                  <div className="meeting-todo-row-top">
                    <input
                      className="meeting-todo-title-input"
                      value={d.title}
                      maxLength={120}
                      onChange={(e) => patchDraft(d.id, { title: e.target.value })}
                      onBlur={() => void saveNow(d)}
                    />
                    <button type="button" className="meeting-todo-remove" title="删除候选待办" disabled={busy} onClick={() => void removeDraft(d)}>
                      ×
                    </button>
                  </div>
                  <div className="meeting-todo-row-meta">
                    <label className="meeting-todo-field">
                      <span>负责人</span>
                      <select
                        value={d.assignee_id || ''}
                        onChange={(e) => changeAndSave(d, { assignee_id: e.target.value || null })}
                      >
                        <option value="">{d.assignee_raw ? `待确认（${d.assignee_raw}）` : '未分配'}</option>
                        {orgMembers.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.display_name}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="meeting-todo-field">
                      <span>日期</span>
                      <input
                        type="date"
                        value={dateVal}
                        onChange={(e) => {
                          const next = applyDateTime(d, e.target.value, timeVal)
                          changeAndSave(d, { start_at: next.start_at, end_at: next.end_at, all_day: next.all_day, include_calendar: next.include_calendar })
                        }}
                      />
                    </label>
                    <label className="meeting-todo-field">
                      <span>时间</span>
                      <input
                        type="time"
                        value={timeVal}
                        disabled={!dateVal}
                        onChange={(e) => {
                          const next = applyDateTime(d, dateVal, e.target.value)
                          changeAndSave(d, { start_at: next.start_at, end_at: next.end_at, all_day: next.all_day })
                        }}
                      />
                    </label>
                    <label className="meeting-todo-cal-check" title="确认后同时创建日历日程">
                      <input
                        type="checkbox"
                        checked={d.include_calendar}
                        disabled={!d.start_at}
                        onChange={(e) => changeAndSave(d, { include_calendar: e.target.checked })}
                      />
                      <span>加入日历</span>
                    </label>
                  </div>
                  <div className="meeting-todo-row-extra">
                    <input
                      className="meeting-todo-desc-input"
                      value={d.description}
                      placeholder="简述"
                      maxLength={1000}
                      onChange={(e) => patchDraft(d.id, { description: e.target.value })}
                      onBlur={() => void saveNow(d)}
                    />
                    <input
                      className="meeting-todo-location-input"
                      value={d.location}
                      placeholder="地点"
                      maxLength={200}
                      onChange={(e) => patchDraft(d.id, { location: e.target.value })}
                      onBlur={() => void saveNow(d)}
                    />
                  </div>
                  {d.source_quote && <div className="meeting-todo-quote">“{d.source_quote}”</div>}
                </div>
              </div>
            )
          })}
        </div>
      )}

      {confirmed.length > 0 && (
        <div className="meeting-todo-confirmed">
          <span>已同步到待办：</span>
          {confirmed.map((d) => (
            <span className="meeting-todo-confirmed-chip" key={d.id}>
              {d.title}
              {d.event_id ? ' · 含日程' : ''}
            </span>
          ))}
        </div>
      )}
      {error && <div className="meeting-todo-error">{error}</div>}
    </div>
  )
}
