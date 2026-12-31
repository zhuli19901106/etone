import { useEffect, useState, type Dispatch, type SetStateAction } from 'react'

const PERSIST_PREFIX = 'etone_ui_v1:'

export function readPersisted<T>(key: string, fallback: T): T {
  try {
    const raw = window.localStorage.getItem(PERSIST_PREFIX + key)
    if (raw !== null) return JSON.parse(raw) as T
  } catch {
    // ignore corrupt storage / private mode errors
  }
  return fallback
}

export function writePersisted<T>(key: string, value: T) {
  try {
    window.localStorage.setItem(PERSIST_PREFIX + key, JSON.stringify(value))
  } catch {
    // ignore quota / private mode errors
  }
}

export function removePersisted(key: string) {
  try {
    window.localStorage.removeItem(PERSIST_PREFIX + key)
  } catch {
    // ignore
  }
}

/**
 * React state backed by localStorage. Survives F5 / Ctrl+F5 and tab switches
 * (components remount and restore their previous input/filter state).
 */
export function usePersistentState<T>(key: string, initial: T | (() => T)): [T, Dispatch<SetStateAction<T>>] {
  const [value, setValue] = useState<T>(() => {
    const fallback = typeof initial === 'function' ? (initial as () => T)() : initial
    return readPersisted(key, fallback)
  })
  useEffect(() => {
    writePersisted(key, value)
  }, [key, value])
  return [value, setValue]
}

// Chat composer drafts are stored per conversation so switching conversations,
// refreshing or hard-refreshing never loses a half-typed message.
const CHAT_DRAFT_PREFIX = 'etone_chat_draft_v1:'

export function readChatDraft(conversationId: string): string {
  try {
    return window.localStorage.getItem(CHAT_DRAFT_PREFIX + conversationId) || ''
  } catch {
    return ''
  }
}

export function writeChatDraft(conversationId: string, text: string) {
  try {
    if (text) window.localStorage.setItem(CHAT_DRAFT_PREFIX + conversationId, text)
    else window.localStorage.removeItem(CHAT_DRAFT_PREFIX + conversationId)
  } catch {
    // ignore
  }
}
