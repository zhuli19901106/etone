import type { WSEvent } from './types'

type Listener = (ev: WSEvent) => void

let ws: WebSocket | null = null
let listeners = new Set<Listener>()
let retry = 0
let retryTimer: number | undefined
let activeToken = ''
let activeOrg = ''
let manualClose = false

function notify(ev: WSEvent) {
  listeners.forEach((fn) => {
    try {
      fn(ev)
    } catch (err) {
      console.error('ws listener error', err)
    }
  })
}

function connect(token: string, orgId: string) {
  if (!token || !orgId) return
  manualClose = false
  if (ws && activeToken === token && activeOrg === orgId && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return
  }
  teardown()
  activeToken = token
  activeOrg = orgId
  open()
}

function open() {
  if (!activeToken || !activeOrg) return
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:'
  const url = `${proto}//${location.host}/ws?token=${encodeURIComponent(activeToken)}&org=${encodeURIComponent(activeOrg)}`
  const socket = new WebSocket(url)
  ws = socket
  socket.onopen = () => {
    retry = 0
    notify({ type: 'ws.connected', data: null })
  }
  socket.onmessage = (e) => {
    try {
      const ev = JSON.parse(e.data) as WSEvent
      notify(ev)
    } catch {
      // ignore malformed frames
    }
  }
  socket.onclose = () => {
    if (ws !== socket) return
    ws = null
    notify({ type: 'ws.disconnected', data: null })
    if (!manualClose) {
      retry = Math.min(retry + 1, 6)
      retryTimer = window.setTimeout(open, 400 * retry)
    }
  }
  socket.onerror = () => {
    try {
      socket.close()
    } catch {
      // ignore
    }
  }
}

function teardown() {
  if (retryTimer) {
    window.clearTimeout(retryTimer)
    retryTimer = undefined
  }
  if (ws) {
    const old = ws
    ws = null
    old.onclose = null
    try {
      old.close()
    } catch {
      // ignore
    }
  }
}

function disconnect() {
  manualClose = true
  activeToken = ''
  activeOrg = ''
  teardown()
}

function send(obj: unknown) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(obj))
  }
}

function addListener(fn: Listener) {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}

export const realtime = { connect, disconnect, send, addListener }
