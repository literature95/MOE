import { useEffect, useState } from 'react'

interface UpdaterStatus {
  state:
    'idle' | 'checking' | 'available' | 'not-available' | 'downloading' | 'downloaded' | 'error'
  version?: string
  percent?: number
  message?: string
  manual?: boolean
}

// 自动更新提示条：下载中显示进度，下载完成后提供「重启并安装」按钮。
// 只在有实际可操作状态时出现，不打断主界面。
export default function UpdateBanner() {
  const [status, setStatus] = useState<UpdaterStatus>({ state: 'idle' })
  const [installing, setInstalling] = useState(false)

  useEffect(() => {
    const api = window.electronAPI?.updater
    if (!api) return
    let cancelled = false
    api
      .status()
      .then((s) => {
        if (!cancelled && s) setStatus(s as UpdaterStatus)
      })
      .catch(() => {})
    const off = api.onStatus((s) => {
      if (!cancelled) setStatus(s as UpdaterStatus)
    })
    return () => {
      cancelled = true
      off()
    }
  }, [])

  useEffect(() => {
    if (status.state !== 'error' && status.state !== 'not-available') return
    const timer = setTimeout(() => setStatus({ state: 'idle' }), 6000)
    return () => clearTimeout(timer)
  }, [status])

  const state = status.state
  if (state === 'error' && !status.manual) return null
  if (state === 'not-available' && !status.manual) return null
  if (
    state !== 'available' &&
    state !== 'downloading' &&
    state !== 'downloaded' &&
    state !== 'error' &&
    state !== 'not-available'
  ) {
    return null
  }

  return (
    <div className="fixed bottom-3 right-3 z-[70] max-w-[320px]">
      <div
        className="rounded-xl border shadow-lg px-3 py-2 text-xs flex items-center gap-2"
        style={{ background: 'var(--card-bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
      >
        {state === 'not-available' ? (
          <span style={{ color: 'var(--text-secondary)' }}>当前已是最新版本</span>
        ) : state === 'error' ? (
          <span style={{ color: 'var(--text-secondary)' }} title={status.message || ''}>
            检查更新失败
          </span>
        ) : state === 'downloaded' ? (
          <>
            <span>新版本{status.version ? ` v${status.version}` : ''} 已下载完成</span>
            <button
              onClick={async () => {
                if (!window.electronAPI?.updater) return
                setInstalling(true)
                try {
                  await window.electronAPI.updater.install()
                } catch {
                  setInstalling(false)
                }
              }}
              disabled={installing}
              className="px-2 py-1 rounded-lg text-white disabled:opacity-50"
              style={{ background: 'var(--accent)' }}
            >
              {installing ? '正在重启…' : '重启并安装'}
            </button>
          </>
        ) : (
          <>
            <span>
              {state === 'available'
                ? `发现新版本${status.version ? ` v${status.version}` : ''}，准备下载…`
                : `正在下载更新${status.version ? ` v${status.version}` : ''} ${
                    typeof status.percent === 'number' ? `${Math.round(status.percent)}%` : ''
                  }`}
            </span>
            {typeof status.percent === 'number' && (
              <div
                className="w-16 h-1.5 rounded-full overflow-hidden shrink-0"
                style={{ background: 'var(--bg-secondary)' }}
              >
                <div
                  className="h-full"
                  style={{
                    width: `${Math.max(0, Math.min(100, status.percent))}%`,
                    background: 'var(--accent)',
                  }}
                />
              </div>
            )}
          </>
        )}
      </div>
    </div>
  )
}
