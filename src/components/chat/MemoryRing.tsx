import { useMemo, useState } from 'react'
import { useStore } from '../../store'
import { analyzeContext } from '../../utils/contextAnalysis'

function formatTokens(n: number): string {
  if (n <= 0) return '0'
  if (n < 1000) return String(n)
  return `${(n / 1000).toFixed(2)}K`
}

function formatUsed(n: number): string {
  if (n <= 0) return '0'
  if (n < 1000) return String(n)
  return `${(n / 1000).toFixed(1)}K`
}

export function MemoryRing() {
  const messages = useStore((s) => s.messages)
  const contextWindow = useStore((s) => s.config.contextWindow)
  const [hover, setHover] = useState(false)

  const analysis = useMemo(() => analyzeContext(messages), [messages])
  const windowTokens = contextWindow && contextWindow > 0 ? contextWindow : 128_000
  const usedTokens = analysis.totalTokens
  const pctRaw = (usedTokens / windowTokens) * 100
  const pct = Math.min(pctRaw, 100)
  const r = 10
  const circ = 2 * Math.PI * r
  const offset = circ - (pct / 100) * circ
  const color = pctRaw >= 90 ? 'var(--danger)' : pctRaw >= 70 ? '#f59e0b' : 'var(--accent)'

  const blocks = analysis.block
  const segments = [
    { key: 'user', label: '用户输入', value: blocks.user, color: '#10b981' },
    { key: 'assistant', label: '助手回复', value: blocks.assistant, color: '#8b5cf6' },
    { key: 'toolCalls', label: '工具调用', value: blocks.toolCalls, color: '#f59e0b' },
    { key: 'toolResults', label: '工具结果', value: blocks.toolResults, color: '#06b6d4' },
  ]
  const segTotal = Math.max(1, usedTokens)

  return (
    <div
      className="shrink-0 relative flex items-center justify-center"
      style={{ width: 28, height: 28 }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
    >
      <svg width="28" height="28" viewBox="0 0 28 28">
        <circle cx="14" cy="14" r={r} fill="none" stroke="var(--bg-tertiary)" strokeWidth="3" />
        <circle
          cx="14"
          cy="14"
          r={r}
          fill="none"
          stroke={color}
          strokeWidth="3"
          strokeDasharray={circ}
          strokeDashoffset={offset}
          transform="rotate(-90 14 14)"
          style={{ transition: 'stroke-dashoffset 0.4s' }}
        />
      </svg>

      {hover && (
        <div
          className="absolute bottom-full left-1/2 -translate-x-1/2 mb-2 rounded-xl shadow-xl pointer-events-none"
          style={{
            width: 248,
            padding: '12px 14px',
            background: 'var(--card-bg)',
            border: '1px solid var(--border)',
            color: 'var(--text)',
            zIndex: 60,
          }}
        >
          <div className="text-xs font-semibold" style={{ color: 'var(--text)' }}>
            上下文用量
          </div>
          <div className="flex items-baseline gap-2 mt-2">
            <span className="text-xl font-semibold leading-none" style={{ color: 'var(--text)' }}>
              {pctRaw.toFixed(2)}%
            </span>
            <span className="text-[10px]" style={{ color: 'var(--text-tertiary)' }}>
              已使用 {formatUsed(usedTokens)} / {formatUsed(windowTokens)}
            </span>
          </div>
          <div
            className="flex w-full rounded-full overflow-hidden mt-2"
            style={{ height: 6, background: 'var(--bg-tertiary)' }}
          >
            {segments.map((s) =>
              s.value > 0 ? (
                <div
                  key={s.key}
                  style={{
                    width: `${(s.value / segTotal) * 100}%`,
                    background: s.color,
                    height: '100%',
                  }}
                />
              ) : null
            )}
          </div>
          <div className="mt-3 space-y-1.5">
            {segments.map((s) => (
              <div key={s.key} className="flex items-center gap-2 text-[11px]">
                <span
                  className="shrink-0 rounded-full"
                  style={{ width: 7, height: 7, background: s.color }}
                />
                <span className="flex-1 truncate" style={{ color: 'var(--text-secondary)' }}>
                  {s.label}
                </span>
                <span style={{ color: 'var(--text-tertiary)' }}>~{formatTokens(s.value)}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
