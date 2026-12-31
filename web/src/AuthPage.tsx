import { friendlyError } from './errors'
import { useState, type FormEvent } from 'react'
import { api, type AuthResult } from './api'

export function AuthPage({ onAuth, invitePending }: { onAuth: (res: AuthResult) => void; invitePending?: boolean }) {
  const [mode, setMode] = useState<'login' | 'register'>('login')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)

  async function submit(e: FormEvent) {
    e.preventDefault()
    setError('')
    setLoading(true)
    try {
      const res =
        mode === 'login'
          ? await api.login(username.trim(), password)
          : await api.register(username.trim(), password, displayName.trim())
      onAuth(res)
    } catch (err) {
      setError(friendlyError(err, '操作失败'))
    } finally {
      setLoading(false)
    }
  }

  function switchMode(next: 'login' | 'register') {
    setMode(next)
    setError('')
  }

  return (
    <div className="auth-page">
      <div className="auth-card">
        <div className="auth-brand">
          <div className="auth-logo">易</div>
          <div>
            <div className="auth-title">易通</div>
            <div className="auth-subtitle">etone · 简单好用的团队即时通讯</div>
          </div>
        </div>
        {invitePending && <div className="invite-banner">你收到了一份组织邀请，登录或注册后将自动加入该组织。</div>}
        <div className="auth-tabs">
          <button className={mode === 'login' ? 'active' : ''} onClick={() => switchMode('login')} type="button">
            登录
          </button>
          <button className={mode === 'register' ? 'active' : ''} onClick={() => switchMode('register')} type="button">
            注册
          </button>
        </div>
        <form onSubmit={submit} className="auth-form">
          <label>
            <span>用户名</span>
            <input
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="3-32 位字母、数字、下划线"
              autoComplete="username"
              autoFocus
              required
            />
          </label>
          {mode === 'register' && (
            <label>
              <span>显示名称</span>
              <input value={displayName} onChange={(e) => setDisplayName(e.target.value)} placeholder="同事看到的名字（可选）" maxLength={32} />
            </label>
          )}
          <label>
            <span>密码</span>
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="至少 6 位"
              autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
              required
            />
          </label>
          {error && <div className="auth-error">{error}</div>}
          <button type="submit" className="btn btn-primary auth-submit" disabled={loading}>
            {loading ? '请稍候…' : mode === 'login' ? '登录' : '注册'}
          </button>
        </form>
      </div>
    </div>
  )
}
