import { useEffect, useState } from 'react'
import { fetchMemoryUsage } from '../../api'

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)}K`
  return `${(bytes / 1048576).toFixed(1)}M`
}

export function MemoryRing({ sessionId }: { sessionId: string }) {
  const [usage, setUsage] = useState({ percent: 0, used_bytes: 0, capacity_bytes: 1048576 })
  const [hover, setHover] = useState(false)

  useEffect(() => {
    // sessionId 为空时获取全局用量，与 MemoryTab 保持同源同步
    fetchMemoryUsage(sessionId)
      .then(setUsage)
      .catch((e) => console.warn('[memory] fetch usage failed:', e))
  }, [sessionId])

  const pct = usage.percent
  const r = 10
  const circ = 2 * Math.PI * r
  const offset = circ - (Math.min(pct, 100) / 100) * circ
  const color = pct >= 90 ? 'var(--danger)' : pct >= 70 ? '#f59e0b' : 'var(--accent)'
  const label = pct >= 100 ? '满' : `${Math.round(pct)}%`
  const used = formatBytes(usage.used_bytes)
  const cap = formatBytes(usage.capacity_bytes)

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
      <span className="absolute text-[9px] font-medium" style={{ color: 'var(--text-secondary)' }}>
        {label}
      </span>

      {hover && (
        <div
          className="absolute bottom-full left-1/2 -translate-x-1/2 mb-2 px-3 py-2 rounded-lg shadow-lg text-xs whitespace-nowrap pointer-events-none"
          style={{
            background: 'var(--card-bg)',
            border: '1px solid var(--border)',
            color: 'var(--text)',
            zIndex: 50,
          }}
        >
          <div className="font-medium mb-1" style={{ color: 'var(--text)' }}>
            记忆用量
          </div>
          <div style={{ color: 'var(--text-tertiary)' }}>
            {pct.toFixed(1)}% · {used} / {cap}
          </div>
          <div style={{ color: 'var(--text-tertiary)' }}>上下文已使用</div>
          <div
            className="absolute top-full left-1/2 -translate-x-1/2"
            style={{
              width: 0,
              height: 0,
              borderLeft: '5px solid transparent',
              borderRight: '5px solid transparent',
              borderTop: '5px solid var(--border)',
            }}
          />
        </div>
      )}
    </div>
  )
}
