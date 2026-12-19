import type { ResumeStatus } from '../../api'

interface Props {
  info: ResumeStatus
  onResume: () => void
  onDiscard: () => void
}

export function SessionRestore({ info, onResume, onDiscard }: Props) {
  return (
    <div className="w-full max-w-2xl mx-auto mt-3 px-4 shrink-0">
      <div
        className="flex items-center justify-between gap-3 px-4 py-3 rounded-xl border text-xs"
        style={{ background: 'var(--bg-secondary)', borderColor: 'var(--border)' }}
      >
        <div className="min-w-0">
          <p className="font-medium" style={{ color: 'var(--text)' }}>
            检测到未完成的会话（第 {info.turn_n} 轮，可能因进程中断遗留）
          </p>
          {info.last_message?.content && (
            <p className="truncate mt-0.5" style={{ color: 'var(--text-tertiary)' }}>
              {info.last_message.content}
            </p>
          )}
        </div>
        <div className="flex gap-2 shrink-0">
          <button
            onClick={onDiscard}
            className="px-3 py-1.5 rounded-lg transition-all hover:opacity-70"
            style={{ background: 'var(--bg)', color: 'var(--text-secondary)' }}
          >
            放弃
          </button>
          <button
            onClick={onResume}
            className="px-3 py-1.5 rounded-lg transition-all hover:opacity-70"
            style={{ background: 'var(--accent)', color: '#fff' }}
          >
            恢复
          </button>
        </div>
      </div>
    </div>
  )
}
