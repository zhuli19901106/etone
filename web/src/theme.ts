export type ThemeMode = 'light' | 'dark' | 'system'

export interface ThemeColor {
  key: string
  name: string
  value: string
}

export const THEME_COLORS: ThemeColor[] = [
  { key: 'xingchen', name: '星辰', value: '#3370ff' },
  { key: 'qingkong', name: '晴空', value: '#14b8d4' },
  { key: 'huguang', name: '湖光', value: '#00a870' },
  { key: 'muguang', name: '暮紫', value: '#7f5af0' },
  { key: 'nuanyang', name: '暖阳', value: '#f97316' },
]

const MODE_KEY = 'etone_theme_mode'
const COLOR_KEY = 'etone_theme_color'

export function getThemeMode(): ThemeMode {
  try {
    const v = localStorage.getItem(MODE_KEY)
    if (v === 'dark' || v === 'system' || v === 'light') return v
  } catch {
    // ignore
  }
  return 'light'
}

export function getThemeColorKey(): string {
  try {
    const v = localStorage.getItem(COLOR_KEY)
    if (v && THEME_COLORS.some((c) => c.key === v)) return v
  } catch {
    // ignore
  }
  return THEME_COLORS[0].key
}

export function resolveThemeMode(mode: ThemeMode = getThemeMode()): 'light' | 'dark' {
  if (mode === 'dark') return 'dark'
  if (mode === 'light') return 'light'
  try {
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  } catch {
    return 'light'
  }
}

export function applyTheme() {
  try {
    const mode = getThemeMode()
    document.documentElement.dataset.theme = resolveThemeMode(mode)
    const color = THEME_COLORS.find((c) => c.key === getThemeColorKey()) || THEME_COLORS[0]
    document.documentElement.style.setProperty('--primary', color.value)
  } catch {
    // ignore
  }
}

export function setThemeMode(mode: ThemeMode) {
  try {
    localStorage.setItem(MODE_KEY, mode)
  } catch {
    // ignore
  }
  applyTheme()
}

export function setThemeColorKey(key: string) {
  try {
    localStorage.setItem(COLOR_KEY, key)
  } catch {
    // ignore
  }
  applyTheme()
}

export function initTheme() {
  applyTheme()
  try {
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    mq.addEventListener?.('change', () => {
      if (getThemeMode() === 'system') applyTheme()
    })
  } catch {
    // ignore
  }
}
