import { describeMediaError, friendlyError } from './errors'
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { api } from './api'
import type { Org, OrgMember, User } from './types'
import { Avatar } from './components/Avatar'
import { THEME_COLORS, getThemeColorKey, getThemeMode, setThemeColorKey, setThemeMode, type ThemeMode } from './theme'
import {
  getPreferredCameraId,
  getPreferredMicId,
  getPreferredSpeakerId,
  isVirtualDeviceEnabled,
  setPreferredCameraId,
  setPreferredMicId,
  setPreferredSpeakerId,
  setVirtualDeviceEnabled,
} from './storage'

interface Props {
  me: User
  org: Org | null
  selfMember: OrgMember | null
  onClose: () => void
  onOpenProfile: () => void
  notify: (msg: string) => void
}

type Section = 'account' | 'general' | 'media' | 'about'

const SECTIONS: { key: Section; icon: string; label: string }[] = [
  { key: 'account', icon: '👤', label: '账号与安全' },
  { key: 'general', icon: '🎨', label: '通用' },
  { key: 'media', icon: '🎥', label: '视频会议' },
  { key: 'about', icon: 'ℹ️', label: '关于' },
]

const MODE_LABELS: Record<ThemeMode, string> = { light: '浅色', dark: '深色', system: '跟随系统' }

export function SettingsModal({ me, org, selfMember, onClose, onOpenProfile, notify }: Props) {
  const [section, setSection] = useState<Section>('account')

  // ---- theme ----
  const [mode, setModeState] = useState<ThemeMode>(() => getThemeMode())
  const [colorKey, setColorKeyState] = useState<string>(() => getThemeColorKey())

  function changeMode(next: ThemeMode) {
    setModeState(next)
    setThemeMode(next)
  }
  function changeColor(key: string) {
    setColorKeyState(key)
    setThemeColorKey(key)
  }

  // ---- change password ----
  const [oldPw, setOldPw] = useState('')
  const [newPw, setNewPw] = useState('')
  const [confirmPw, setConfirmPw] = useState('')
  const [pwBusy, setPwBusy] = useState(false)
  const [pwMsg, setPwMsg] = useState('')
  const [pwErr, setPwErr] = useState('')

  async function changePassword(e: FormEvent) {
    e.preventDefault()
    setPwMsg('')
    setPwErr('')
    if (!oldPw || !newPw) {
      setPwErr('请填写当前密码和新密码')
      return
    }
    if (newPw.length < 6 || newPw.length > 72) {
      setPwErr('新密码长度需为 6-72 位')
      return
    }
    if (newPw !== confirmPw) {
      setPwErr('两次输入的新密码不一致')
      return
    }
    setPwBusy(true)
    try {
      await api.changePassword(oldPw, newPw)
      setOldPw('')
      setNewPw('')
      setConfirmPw('')
      setPwMsg('密码已修改，下次登录请使用新密码')
      notify('密码修改成功')
    } catch (err) {
      setPwErr(friendlyError(err, '修改密码失败'))
    } finally {
      setPwBusy(false)
    }
  }

  // ---- audio / video device testing ----
  const [audioInputs, setAudioInputs] = useState<MediaDeviceInfo[]>([])
  const [videoInputs, setVideoInputs] = useState<MediaDeviceInfo[]>([])
  const [audioOutputs, setAudioOutputs] = useState<MediaDeviceInfo[]>([])
  const [selectedMic, setSelectedMic] = useState(() => getPreferredMicId())
  const [selectedCam, setSelectedCam] = useState(() => getPreferredCameraId())
  const [selectedSpeaker, setSelectedSpeaker] = useState(() => getPreferredSpeakerId())
  const [testing, setTesting] = useState(false)
  const [micOk, setMicOk] = useState(false)
  const [camOk, setCamOk] = useState(false)
  const [micLevel, setMicLevel] = useState(0)
  const [camInfo, setCamInfo] = useState('')
  const [deviceError, setDeviceError] = useState('')
  const [testVolume, setTestVolume] = useState(40)
  const [virtualDevice, setVirtualDevice] = useState(() => isVirtualDeviceEnabled())
  const previewRef = useRef<HTMLVideoElement | null>(null)

  const refreshDevices = useCallback(async () => {
    const md = navigator.mediaDevices
    if (!md?.enumerateDevices) {
      setDeviceError('当前浏览器不支持媒体设备检测')
      return
    }
    const list = await md.enumerateDevices()
    const mics = list.filter((d) => d.kind === 'audioinput')
    const cams = list.filter((d) => d.kind === 'videoinput')
    const outs = list.filter((d) => d.kind === 'audiooutput')
    setAudioInputs(mics)
    setVideoInputs(cams)
    setAudioOutputs(outs)
    setSelectedMic((prev) => {
      const want = prev || getPreferredMicId()
      return want && mics.some((d) => d.deviceId === want) ? want : mics[0]?.deviceId || ''
    })
    setSelectedCam((prev) => {
      const want = prev || getPreferredCameraId()
      return want && cams.some((d) => d.deviceId === want) ? want : cams[0]?.deviceId || ''
    })
    setSelectedSpeaker((prev) => {
      const want = prev || getPreferredSpeakerId()
      return want && outs.some((d) => d.deviceId === want) ? want : outs[0]?.deviceId || ''
    })
  }, [])

  useEffect(() => {
    refreshDevices().catch((err) => setDeviceError(describeMediaError(err)))
    const md = navigator.mediaDevices
    const onChange = () => {
      refreshDevices().catch(() => {})
    }
    md?.addEventListener?.('devicechange', onChange)
    return () => {
      md?.removeEventListener?.('devicechange', onChange)
    }
  }, [refreshDevices])

  // Leaving the video-meeting tab stops any running device test.
  useEffect(() => {
    if (section !== 'media' && testing) setTesting(false)
  }, [section, testing])

  useEffect(() => {
    if (!testing || section !== 'media') return
    let cancelled = false
    let micStream: MediaStream | null = null
    let camStream: MediaStream | null = null
    let audioCtx: AudioContext | null = null
    let source: MediaStreamAudioSourceNode | null = null
    let raf = 0

    const startMeter = (analyser: AnalyserNode) => {
      const buf = new Float32Array(analyser.fftSize)
      const loop = () => {
        analyser.getFloatTimeDomainData(buf)
        let sum = 0
        for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i]
        const rms = Math.sqrt(sum / buf.length)
        setMicLevel(Math.min(100, Math.round(rms * 450)))
        raf = requestAnimationFrame(loop)
      }
      loop()
    }

    async function start() {
      setDeviceError('')
      setMicOk(false)
      setCamOk(false)
      setMicLevel(0)
      setCamInfo('')
      const md = navigator.mediaDevices
      if (!md?.getUserMedia) {
        setDeviceError('当前浏览器不支持音视频采集')
        return
      }
      try {
        const s = await md.getUserMedia({ audio: selectedMic ? { deviceId: { exact: selectedMic } } : true })
        if (cancelled) {
          s.getTracks().forEach((t) => t.stop())
        } else {
          micStream = s
          setMicOk(true)
          const AudioCtx =
            window.AudioContext ||
            (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
          if (AudioCtx) {
            audioCtx = new AudioCtx()
            if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {})
            source = audioCtx.createMediaStreamSource(s)
            const analyser = audioCtx.createAnalyser()
            analyser.fftSize = 1024
            analyser.smoothingTimeConstant = 0.5
            source.connect(analyser)
            startMeter(analyser)
          }
        }
      } catch (err) {
        if (!cancelled) setDeviceError((prev) => (prev ? prev + '；' : '') + '麦克风：' + describeMediaError(err))
      }
      try {
        const s = await md.getUserMedia({
          video: selectedCam
            ? { deviceId: { exact: selectedCam }, width: { ideal: 1280 }, height: { ideal: 720 } }
            : { width: { ideal: 1280 }, height: { ideal: 720 } },
        })
        if (cancelled) {
          s.getTracks().forEach((t) => t.stop())
        } else {
          camStream = s
          setCamOk(true)
          const el = previewRef.current
          if (el) {
            el.srcObject = s
            el.play().catch(() => {})
          }
        }
      } catch (err) {
        if (!cancelled) setDeviceError((prev) => (prev ? prev + '；' : '') + '摄像头：' + describeMediaError(err))
      }
      if (!cancelled) refreshDevices().catch(() => {})
    }

    start()

    return () => {
      cancelled = true
      cancelAnimationFrame(raf)
      try {
        source?.disconnect()
      } catch {
        // ignore
      }
      audioCtx?.close().catch(() => {})
      micStream?.getTracks().forEach((t) => t.stop())
      camStream?.getTracks().forEach((t) => t.stop())
      if (previewRef.current) previewRef.current.srcObject = null
    }
  }, [testing, section, selectedMic, selectedCam, refreshDevices])

  async function playTestTone() {
    try {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
      if (!AudioCtx) {
        notify('当前浏览器不支持音频播放')
        return
      }
      const ctx = new AudioCtx()
      const withSink = ctx as AudioContext & { setSinkId?: (id: string) => Promise<void> }
      if (selectedSpeaker && typeof withSink.setSinkId === 'function') {
        try {
          await withSink.setSinkId(selectedSpeaker)
        } catch {
          // fallback to default output
        }
      }
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.type = 'sine'
      osc.frequency.value = 440
      const now = ctx.currentTime
      const peak = Math.max(0.0001, (testVolume / 100) * 0.35)
      gain.gain.setValueAtTime(0, now)
      gain.gain.linearRampToValueAtTime(peak, now + 0.05)
      gain.gain.setValueAtTime(peak, now + 0.75)
      gain.gain.linearRampToValueAtTime(0, now + 0.95)
      osc.connect(gain)
      gain.connect(ctx.destination)
      osc.start(now)
      osc.stop(now + 1.0)
      window.setTimeout(() => {
        ctx.close().catch(() => {})
      }, 1400)
      notify('已播放测试提示音')
    } catch {
      notify('播放测试提示音失败')
    }
  }

  function micLabel(d: MediaDeviceInfo, i: number) {
    return d.label || `麦克风 ${i + 1}`
  }
  function camLabel(d: MediaDeviceInfo, i: number) {
    return d.label || `摄像头 ${i + 1}`
  }
  function speakerLabel(d: MediaDeviceInfo, i: number) {
    return d.label || `扬声器 ${i + 1}`
  }

  const orgRoleLabel = org?.role === 'owner' ? '组织所有者' : org?.role === 'admin' ? '组织管理员' : '组织成员'

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="settings-window" onClick={(e) => e.stopPropagation()}>
        <div className="settings-titlebar">
          <div className="settings-window-title">设置</div>
          <button className="icon-btn" title="关闭" onClick={onClose}>
            ×
          </button>
        </div>
        <div className="settings-layout">
          <nav className="settings-nav">
            {SECTIONS.map((s) => (
              <button
                key={s.key}
                className={`settings-nav-item${section === s.key ? ' active' : ''}`}
                onClick={() => setSection(s.key)}
              >
                <span className="settings-nav-icon">{s.icon}</span>
                <span>{s.label}</span>
              </button>
            ))}
          </nav>

          <div className="settings-content">
            {section === 'account' && (
              <div>
                <div className="settings-page-title">账号与安全</div>
                <div className="settings-block">
                  <div className="settings-block-title">我的账号</div>
                  <div className="settings-account-row">
                    <Avatar name={me.display_name} color={me.avatar_color} size={52} />
                    <div className="settings-account-info">
                      <div className="settings-account-name">
                        {me.display_name}
                        {me.is_super_admin ? (
                          <span className="tag tag-super">超级管理员</span>
                        ) : me.is_platform_admin ? (
                          <span className="tag tag-platform">平台管理员</span>
                        ) : null}
                      </div>
                      <div className="settings-account-sub">
                        @{me.username}
                        {org ? ` · ${org.name} · ${orgRoleLabel}` : ''}
                      </div>
                      {selfMember?.signature && <div className="settings-account-sig">{selfMember.signature}</div>}
                    </div>
                    <button className="btn btn-ghost btn-sm" onClick={onOpenProfile}>
                      查看个人资料
                    </button>
                  </div>
                  <div className="settings-hint">
                    头像、姓名、个性签名、手机号等个人资料可在「个人资料」中查看；部分字段由组织管理员维护。
                  </div>
                </div>

                <div className="settings-block">
                  <div className="settings-block-title">修改登录密码</div>
                  <div className="settings-hint">修改后下次登录请使用新密码，当前登录不会退出。</div>
                  <form className="password-form" onSubmit={changePassword}>
                    <label className="settings-field">
                      <span>当前密码</span>
                      <input
                        type="password"
                        value={oldPw}
                        onChange={(e) => setOldPw(e.target.value)}
                        placeholder="输入当前密码"
                        autoComplete="current-password"
                      />
                    </label>
                    <label className="settings-field">
                      <span>新密码</span>
                      <input
                        type="password"
                        value={newPw}
                        onChange={(e) => setNewPw(e.target.value)}
                        placeholder="6-72 位"
                        autoComplete="new-password"
                      />
                    </label>
                    <label className="settings-field">
                      <span>确认新密码</span>
                      <input
                        type="password"
                        value={confirmPw}
                        onChange={(e) => setConfirmPw(e.target.value)}
                        placeholder="再次输入新密码"
                        autoComplete="new-password"
                      />
                    </label>
                    {pwErr && <div className="auth-error">{pwErr}</div>}
                    {pwMsg && <div className="settings-ok-msg">{pwMsg}</div>}
                    <div className="password-form-actions">
                      <button type="submit" className="btn btn-primary btn-sm" disabled={pwBusy || !oldPw || !newPw}>
                        {pwBusy ? '提交中…' : '修改密码'}
                      </button>
                    </div>
                  </form>
                </div>
              </div>
            )}

            {section === 'general' && (
              <div>
                <div className="settings-page-title">通用</div>
                <div className="settings-block">
                  <div className="settings-block-title">主题模式</div>
                  <div className="theme-card-grid">
                    {(['light', 'dark', 'system'] as ThemeMode[]).map((m) => (
                      <button
                        key={m}
                        type="button"
                        className={`theme-card${mode === m ? ' active' : ''}`}
                        onClick={() => changeMode(m)}
                      >
                        <div className={`theme-mock theme-mock-${m}`}>
                          <div className="theme-mock-side">
                            <span className="tm-dot" />
                            <span className="tm-line short" />
                            <span className="tm-line" />
                            <span className="tm-line" />
                          </div>
                          <div className="theme-mock-main">
                            <span className="tm-line" />
                            <span className="tm-bubble" />
                            <span className="tm-bubble short" />
                            <span className="tm-bubble right" />
                          </div>
                        </div>
                        <div className="theme-card-label">
                          <span className={`theme-radio${mode === m ? ' checked' : ''}`} />
                          <span>{MODE_LABELS[m]}</span>
                        </div>
                      </button>
                    ))}
                  </div>
                  <div className="settings-hint">选择「跟随系统」后，将根据操作系统的浅色 / 深色外观自动切换主题。</div>
                </div>

                <div className="settings-block">
                  <div className="settings-block-title">主题色</div>
                  <div className="theme-color-row">
                    {THEME_COLORS.map((c) => (
                      <button
                        key={c.key}
                        type="button"
                        className={`color-swatch${colorKey === c.key ? ' active' : ''}`}
                        onClick={() => changeColor(c.key)}
                        title={c.name}
                      >
                        <span className="color-swatch-dot" style={{ background: c.value }}>
                          {colorKey === c.key && <span className="color-swatch-check">✓</span>}
                        </span>
                        <span className="color-swatch-name">{c.name}</span>
                      </button>
                    ))}
                  </div>
                  <div className="settings-hint">主题色会应用到按钮、链接、选中状态等强调元素。</div>
                </div>
              </div>
            )}

            {section === 'media' && (
              <div>
                <div className="settings-page-title">视频会议</div>
                <div className="settings-block">
                  <div className="settings-block-head">
                    <div>
                      <div className="settings-block-title">音视频设备调试</div>
                      <div className="settings-hint">
                        开会时默认使用真实摄像头和麦克风。可在这里检查权限、选择设备并测试音视频输入输出。
                      </div>
                    </div>
                    <button className="btn btn-primary btn-sm" onClick={() => setTesting((v) => !v)}>
                      {testing ? '停止检测' : '开始设备检测'}
                    </button>
                  </div>

                  <div className="settings-status-row">
                    <span className={`media-chip${micOk ? ' ok' : ''}`}>
                      🎤 麦克风：{testing ? (micOk ? '正常' : '不可用') : '未检测'}
                    </span>
                    <span className={`media-chip${camOk ? ' ok' : ''}`}>
                      📹 摄像头：{testing ? (camOk ? '正常' : '不可用') : '未检测'}
                    </span>
                  </div>

                  {deviceError && <div className="auth-error settings-error">{deviceError}</div>}

                  <div className="settings-device-grid">
                    <label className="settings-field">
                      <span>麦克风</span>
                      <select
                        value={selectedMic}
                        onChange={(e) => {
                          setSelectedMic(e.target.value)
                          setPreferredMicId(e.target.value)
                        }}
                      >
                        {audioInputs.length === 0 && <option value="">未发现麦克风</option>}
                        {audioInputs.map((d, i) => (
                          <option key={d.deviceId || i} value={d.deviceId}>
                            {micLabel(d, i)}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="settings-field">
                      <span>摄像头</span>
                      <select
                        value={selectedCam}
                        onChange={(e) => {
                          setSelectedCam(e.target.value)
                          setPreferredCameraId(e.target.value)
                        }}
                      >
                        {videoInputs.length === 0 && <option value="">未发现摄像头</option>}
                        {videoInputs.map((d, i) => (
                          <option key={d.deviceId || i} value={d.deviceId}>
                            {camLabel(d, i)}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="settings-field">
                      <span>扬声器</span>
                      <select
                        value={selectedSpeaker}
                        onChange={(e) => {
                          setSelectedSpeaker(e.target.value)
                          setPreferredSpeakerId(e.target.value)
                        }}
                      >
                        {audioOutputs.length === 0 && <option value="">使用系统默认输出</option>}
                        {audioOutputs.map((d, i) => (
                          <option key={d.deviceId || i} value={d.deviceId}>
                            {speakerLabel(d, i)}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>

                  <div className="settings-media-grid">
                    <div className="settings-preview-box">
                      <video
                        ref={previewRef}
                        className="settings-preview"
                        autoPlay
                        playsInline
                        muted
                        onLoadedMetadata={(e) => {
                          const v = e.currentTarget
                          if (v.videoWidth) setCamInfo(`${v.videoWidth} × ${v.videoHeight}`)
                        }}
                      />
                      {!camOk && <div className="settings-preview-placeholder">摄像头预览（点击「开始设备检测」）</div>}
                      {camOk && camInfo && <div className="settings-preview-res">{camInfo}</div>}
                    </div>

                    <div className="settings-audio-panel">
                      <div className="settings-mic-head">
                        <span>麦克风输入电平</span>
                        <span className="settings-mic-value">{testing && micOk ? `${micLevel}%` : '--'}</span>
                      </div>
                      <div className="mic-meter">
                        <div
                          className="mic-meter-fill"
                          style={{ width: `${testing && micOk ? micLevel : 0}%` }}
                        />
                      </div>
                      <div className="settings-hint">
                        对着麦克风说话，电平条会随声音跳动；如果始终为 0，请检查系统输入设备或浏览器权限。
                      </div>

                      <div className="settings-speaker-test">
                        <button className="btn btn-ghost btn-sm" onClick={playTestTone}>
                          🔊 播放测试提示音
                        </button>
                        <label className="settings-volume">
                          <span>测试音量 {testVolume}%</span>
                          <input
                            type="range"
                            min={0}
                            max={100}
                            value={testVolume}
                            onChange={(e) => setTestVolume(Number(e.target.value))}
                          />
                        </label>
                      </div>
                    </div>
                  </div>
                </div>

                <div className="settings-block">
                  <div className="settings-block-title">测试选项</div>
                  <label className="settings-switch">
                    <input
                      type="checkbox"
                      checked={virtualDevice}
                      onChange={(e) => {
                        const on = e.target.checked
                        setVirtualDevice(on)
                        setVirtualDeviceEnabled(on)
                        notify(
                          on
                            ? '已开启虚拟测试设备：会议将使用虚拟摄像头/麦克风'
                            : '已关闭虚拟测试设备：会议将使用真实摄像头/麦克风',
                        )
                      }}
                    />
                    <span>
                      <strong>使用虚拟摄像头 / 麦克风（仅测试用）</strong>
                      <span className="settings-hint">
                        默认关闭。只有电脑没有摄像头/麦克风、想模拟开会时才开启；开启后会议顶部会明确显示“测试模式”。
                      </span>
                    </span>
                  </label>
                </div>
              </div>
            )}

            {section === 'about' && (
              <div>
                <div className="settings-page-title">关于</div>
                <div className="settings-about">
                  <div className="settings-about-logo">易</div>
                  <div className="settings-about-name">易通 etone</div>
                  <div className="settings-about-version">版本 0.1.0 · M1 骨架</div>
                  <div className="settings-about-desc">
                    自托管团队即时通讯平台：多组织与组织架构、单聊群聊、文件与图片视频消息、语音视频会议，以及个人资料与偏好设置。
                  </div>
                  <div className="settings-about-meta">
                    <div>当前组织：{org?.name || '—'}</div>
                    <div>当前账号：{me.display_name}（@{me.username}）</div>
                    <div>设计参考：飞书帮助中心（主题模式与主题色、个人设置、音视频设备测试）</div>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
