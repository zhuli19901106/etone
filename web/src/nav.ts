export type MainTab = 'messages' | 'contacts' | 'docs' | 'calendar' | 'admin'

export interface ParsedRoute {
  tab: MainTab
  entityId: string | null
}

export function isMainTab(value: string): value is MainTab {
  return value === 'messages' || value === 'contacts' || value === 'docs' || value === 'calendar' || value === 'admin'
}

export function parseRoute(loc: Location = window.location): ParsedRoute {
  const segments = loc.pathname
    .split('/')
    .filter(Boolean)
    .map((s) => {
      try {
        return decodeURIComponent(s)
      } catch {
        return s
      }
    })
  const first = segments[0] || ''
  const tab: MainTab = isMainTab(first) ? first : 'messages'
  const entityId = segments[1] ? segments[1] : null
  return { tab, entityId }
}

export function routePath(tab: MainTab, entityId?: string | null): string {
  if (tab === 'messages') return entityId ? `/messages/${encodeURIComponent(entityId)}` : '/messages'
  if (tab === 'contacts') return entityId ? `/contacts/${encodeURIComponent(entityId)}` : '/contacts'
  if (tab === 'docs') return entityId ? `/docs/${encodeURIComponent(entityId)}` : '/docs'
  if (tab === 'calendar') return '/calendar'
  return '/admin'
}

function currentUrlWithPath(path: string): string {
  const url = new URL(window.location.href)
  return path + url.search + url.hash
}

export function syncUrl(path: string) {
  const next = currentUrlWithPath(path)
  const current = window.location.pathname + window.location.search + window.location.hash
  if (next !== current) {
    window.history.replaceState(null, '', next)
  }
}

export function navigateUrl(path: string) {
  const next = currentUrlWithPath(path)
  const current = window.location.pathname + window.location.search + window.location.hash
  if (next !== current) {
    window.history.pushState(null, '', next)
  }
}
