import { useEffect, useState } from 'react'
import { fetchSessions, fetchMemoryUsage, type SessionInfo } from '../../api'
import { type AppConfig } from '../../store'

export interface MemoryTabProps {
  config: AppConfig
  setConfig: (c: Partial<AppConfig>) => void
}

export function MemoryTab({ config, setConfig }: MemoryTabProps) {
  const [sessions, setSessions] = useState<SessionInfo[]>([])
  const [usage, setUsage] = useState({ percent: 0, used_bytes: 0 })

  useEffect(() => {
    if (config.memoryMode !== 'off') {
      fetchSessions()
        .then(setSessions)
        .catch(() => {})
      fetchMemoryUsage(config.sessionId)
        .then(setUsage)
        .catch(() => {})
    }
  }, [config.memoryMode, config.sessionId])

  const loadSession = async (id: string) => {
    // 仅切换 sessionId，ChatPage 的 useEffect 会自动重载历史消息，无需整页刷新
    setConfig({ sessionId: id })
  }

  const capKB = Math.round(1048576 / 1024)

  return (
    <div className="space-y-3">
      <div>
        <div className="text-xs font-medium mb-1.5" style={{ color: 'var(--text-tertiary)' }}>
          记忆类型
        </div>
        <div className="flex gap-2">
          {(['off', 'basic', 'summary'] as const).map((mode) => (
            <button
              key={mode}
              onClick={() => setConfig({ memoryMode: mode })}
              className={`flex-1 py-2 rounded-xl text-xs font-medium transition-all ${config.memoryMode === mode ? 'text-white' : 'opacity-60'}`}
              style={{
                background: config.memoryMode === mode ? 'var(--accent)' : 'var(--card-bg)',
                color: config.memoryMode === mode ? '#fff' : 'var(--text)',
                border: config.memoryMode === mode ? 'none' : '1px solid var(--border)',
              }}
            >
              {{ off: '无', basic: '对话', summary: '总结' }[mode]}
            </button>
          ))}
        </div>
      </div>
      {config.memoryMode !== 'off' && (
        <>
          {usage.used_bytes > 0 && (
            <div
              className="text-xs p-2 rounded-lg flex items-center gap-2"
              style={{ background: 'var(--bg-secondary)', color: 'var(--text-tertiary)' }}
            >
              <span>记忆容量:</span>
              <div className="flex-1 h-2 rounded-full" style={{ background: 'var(--bg-tertiary)' }}>
                <div
                  className="h-full rounded-full transition-all"
                  style={{
                    width: `${Math.min(usage.percent, 100)}%`,
                    background:
                      usage.percent >= 90
                        ? 'var(--danger)'
                        : usage.percent >= 70
                          ? '#f59e0b'
                          : 'var(--accent)',
                  }}
                />
              </div>
              <span className="shrink-0">
                {Math.round(usage.used_bytes / 1024)}KB/{capKB}KB
              </span>
            </div>
          )}
          {sessions.length > 0 && (
            <div>
              <div className="text-xs font-medium mb-1.5" style={{ color: 'var(--text-tertiary)' }}>
                历史会话
              </div>
              <div className="space-y-1 max-h-40 overflow-y-auto">
                {sessions.map((s) => {
                  const active = config.sessionId === s.id
                  return (
                    <button
                      key={s.id}
                      onClick={() => loadSession(s.id)}
                      className={`w-full text-left px-2.5 py-1.5 rounded-lg text-xs transition-all ${active ? 'text-white' : 'opacity-70 hover:opacity-100'}`}
                      style={{
                        background: active ? 'var(--accent)' : 'var(--card-bg)',
                        border: '1px solid var(--border)',
                      }}
                    >
                      <div className="flex items-center justify-between">
                        <span className="truncate">{s.id.slice(0, 12)}...</span>
                        <span className="text-[10px] opacity-60">
                          {s.size ? `${Math.round(s.size / 1024)}KB` : ''}
                        </span>
                      </div>
                      <div className="text-[10px] opacity-60">{s.updated_at}</div>
                    </button>
                  )
                })}
              </div>
            </div>
          )}
        </>
      )}
      <div
        className="text-xs p-2 rounded-lg"
        style={{ background: 'var(--bg-secondary)', color: 'var(--text-tertiary)' }}
      >
        {config.memoryMode === 'off' && '每次对话独立，不保留上下文。'}
        {config.memoryMode === 'basic' &&
          `文件容量 1MB，超出后自动丢弃最早的消息。当前 ${Math.round(usage.used_bytes / 1024)}KB / 1024KB`}
        {config.memoryMode === 'summary' && `文件容量 1MB，超出后自动总结压缩。`}
      </div>
    </div>
  )
}
