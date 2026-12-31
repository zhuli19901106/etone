import React from 'react'

interface Props {
  children: React.ReactNode
}

interface State {
  hasError: boolean
}

/**
 * Last-resort UI boundary: a rendering error must never leave the user with a
 * blank screen or a raw stack trace. Show a calm recovery page instead.
 */
export class ErrorBoundary extends React.Component<Props, State> {
  state: State = { hasError: false }

  static getDerivedStateFromError(): State {
    return { hasError: true }
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error('UI error boundary caught an error', error, info)
  }

  render() {
    if (!this.state.hasError) return this.props.children
    return (
      <div className="fatal-screen">
        <div className="fatal-card">
          <div className="fatal-icon">☕</div>
          <div className="fatal-title">页面遇到了一点问题</div>
          <div className="fatal-sub">
            刚才的操作没能完成，你的数据不会丢失。可以重新加载页面继续使用；如果问题反复出现，请稍后再试。
          </div>
          <div className="fatal-actions">
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => window.location.reload()}
            >
              重新加载页面
            </button>
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => this.setState({ hasError: false })}
            >
              返回并重试
            </button>
          </div>
        </div>
      </div>
    )
  }
}
