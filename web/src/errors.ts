/**
 * Turn arbitrary JS/network/device/backend errors into concise, user-friendly
 * Chinese messages. Never surface raw English exceptions or stack/debug text.
 */
export function friendlyError(err: unknown, fallback = '操作失败，请稍后重试'): string {
  const e = err as { name?: string; message?: string; status?: number } | string | null | undefined
  const name = typeof e === 'object' && e ? String(e.name || '') : ''
  const raw = (typeof e === 'string' ? e : e?.message || '').trim()
  switch (name) {
    case 'NotAllowedError':
    case 'PermissionDeniedError':
    case 'SecurityError':
      return '没有获得所需权限，请在浏览器中允许后重试'
    case 'NotFoundError':
    case 'DevicesNotFoundError':
      return '未检测到可用设备，请检查设备连接'
    case 'NotReadableError':
    case 'TrackStartError':
      return '设备可能被其他应用占用，请关闭后重试'
    case 'OverconstrainedError':
    case 'NotSupportedError':
      return '当前设备不支持该操作'
    case 'AbortError':
      return '操作已取消或超时，请重试'
    case 'InvalidStateError':
      return '当前状态不支持该操作，请稍后重试'
    case 'QuotaExceededError':
      return '存储空间不足，请清理后重试'
  }
  if (!raw) return fallback
  if (/Failed to fetch|NetworkError|Load failed|fetch failed|ECONNREFUSED|ENOTFOUND|ERR_CONNECTION|network ?error|network request failed/i.test(raw)) {
    return '网络连接异常，请检查网络后重试'
  }
  if (/AbortError|aborted|timeout|timed out/i.test(raw)) {
    return '请求超时，请稍后重试'
  }
  if (/Permission denied|Permission dismissed/i.test(raw)) {
    return '没有获得所需权限，请在浏览器中允许后重试'
  }
  if (/Requested device not found|DevicesNotFoundError/i.test(raw)) {
    return '未检测到可用设备，请检查设备连接'
  }
  if (/Requested device is in use|Could not start video source|TrackStartError/i.test(raw)) {
    return '设备可能被其他应用占用，请关闭后重试'
  }
  const technical = /(exit status|panic:|pq:|sql:|dial tcp|invalid memory|goroutine|runtime error|context deadline|EOF\b|TypeError|ReferenceError|SyntaxError|Cannot read|is not a function|Failed to execute|Failed to load|WebGL)/i.test(raw)
  if (technical) {
    const prefix = raw.split(/[:：]/)[0].trim()
    if (prefix && /[\u4e00-\u9fff]/.test(prefix) && prefix.length <= 30) return prefix + '，请稍后重试'
    return fallback
  }
  if (!/[\u4e00-\u9fff]/.test(raw)) return fallback
  return raw.length > 140 ? raw.slice(0, 140) + '…' : raw
}

export function describeMediaError(err: unknown, fallback = '无法访问设备，请检查设备连接与浏览器权限'): string {
  const e = err as { name?: string; message?: string } | null | undefined
  const name = e?.name || ''
  switch (name) {
    case 'NotAllowedError':
    case 'PermissionDeniedError':
    case 'SecurityError':
      return '没有权限，请在浏览器地址栏允许访问摄像头/麦克风'
    case 'NotFoundError':
    case 'DevicesNotFoundError':
      return '未检测到可用设备，请检查设备连接'
    case 'NotReadableError':
    case 'TrackStartError':
      return '设备被其他程序占用或无法启动，请关闭占用后重试'
    case 'OverconstrainedError':
      return '所选设备不可用，请更换设备后重试'
    default:
      return friendlyError(err, fallback)
  }
}
