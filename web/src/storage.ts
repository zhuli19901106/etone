const MULTITAB_KEY = 'etone_multitab'
const LEGACY_DEBUG_KEY = 'etone_debug_fake_media'
const VIRTUAL_DEVICE_KEY = 'etone_virtual_device'

// URL flags:
//   ?multitab=1  -> this tab uses per-tab sessionStorage (independent logins)
// Legacy ?debug=1 is ignored and cleaned up; virtual devices are now an explicit
// setting in "系统设置" (off by default) so real camera/mic is always the default.
export function initUrlFlags() {
  try {
    sessionStorage.removeItem(LEGACY_DEBUG_KEY)
    const url = new URL(window.location.href)
    let changed = false
    if (url.searchParams.get('multitab') === '1') {
      sessionStorage.setItem(MULTITAB_KEY, '1')
      url.searchParams.delete('multitab')
      changed = true
    }
    if (url.searchParams.has('debug')) {
      url.searchParams.delete('debug')
      changed = true
    }
    if (changed) {
      window.history.replaceState(null, '', url.pathname + (url.search || '') + url.hash)
    }
  } catch {
    // ignore storage/url errors
  }
}

export function isMultiTab(): boolean {
  try {
    return sessionStorage.getItem(MULTITAB_KEY) === '1'
  } catch {
    return false
  }
}

export function setMultiTab(on: boolean) {
  try {
    if (on) sessionStorage.setItem(MULTITAB_KEY, '1')
    else sessionStorage.removeItem(MULTITAB_KEY)
  } catch {
    // ignore
  }
}

// Explicit debug-only toggle living in Settings; never enabled by URL.
export function isVirtualDeviceEnabled(): boolean {
  try {
    return localStorage.getItem(VIRTUAL_DEVICE_KEY) === '1'
  } catch {
    return false
  }
}

export function setVirtualDeviceEnabled(on: boolean) {
  try {
    if (on) localStorage.setItem(VIRTUAL_DEVICE_KEY, '1')
    else localStorage.removeItem(VIRTUAL_DEVICE_KEY)
  } catch {
    // ignore
  }
}

const PREF_MIC_KEY = 'etone_pref_mic'
const PREF_CAM_KEY = 'etone_pref_cam'
const PREF_SPEAKER_KEY = 'etone_pref_speaker'

function getDevicePref(key: string): string {
  try {
    return localStorage.getItem(key) || ''
  } catch {
    return ''
  }
}
function setDevicePref(key: string, id: string) {
  try {
    if (id) localStorage.setItem(key, id)
    else localStorage.removeItem(key)
  } catch {
    // ignore
  }
}

export function getPreferredMicId(): string {
  return getDevicePref(PREF_MIC_KEY)
}
export function setPreferredMicId(id: string) {
  setDevicePref(PREF_MIC_KEY, id)
}
export function getPreferredCameraId(): string {
  return getDevicePref(PREF_CAM_KEY)
}
export function setPreferredCameraId(id: string) {
  setDevicePref(PREF_CAM_KEY, id)
}
export function getPreferredSpeakerId(): string {
  return getDevicePref(PREF_SPEAKER_KEY)
}
export function setPreferredSpeakerId(id: string) {
  setDevicePref(PREF_SPEAKER_KEY, id)
}

export function getStoredValue(key: string): string | null {
  try {
    return isMultiTab() ? sessionStorage.getItem(key) : localStorage.getItem(key)
  } catch {
    return null
  }
}

export function setStoredValue(key: string, value: string) {
  try {
    if (isMultiTab()) sessionStorage.setItem(key, value)
    else localStorage.setItem(key, value)
  } catch {
    // ignore
  }
}

export function removeStoredValue(key: string) {
  try {
    if (isMultiTab()) sessionStorage.removeItem(key)
    else localStorage.removeItem(key)
  } catch {
    // ignore
  }
}
