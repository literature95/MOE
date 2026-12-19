export interface PermissionState {
  requestId: string
  name: string
  args?: Record<string, unknown>
  reason: string
}

interface Props {
  permission: PermissionState
  rememberChoice: boolean
  setRememberChoice: (v: boolean) => void
  onDecide: (allow: boolean) => void
}

export function PermissionDialog({
  permission,
  rememberChoice,
  setRememberChoice,
  onDecide,
}: Props) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div
        className="w-full max-w-md rounded-2xl p-5 shadow-2xl border"
        style={{ background: 'var(--bg-secondary)', borderColor: 'var(--border)' }}
      >
        <p className="text-sm font-medium mb-3" style={{ color: 'var(--text)' }}>
          权限请求：<span className="font-mono">{permission.name}</span>
        </p>
        <p className="text-xs mb-3" style={{ color: 'var(--text-tertiary)' }}>
          {permission.reason}
        </p>
        <pre
          className="text-xs whitespace-pre-wrap break-all max-h-40 overflow-y-auto rounded-lg p-3 mb-4"
          style={{
            background: 'var(--bg)',
            color: 'var(--text-secondary)',
            border: '1px solid var(--border)',
          }}
        >
          {JSON.stringify(permission.args, null, 2)}
        </pre>
        <label
          className="flex items-center gap-2 text-xs mb-4 cursor-pointer"
          style={{ color: 'var(--text-secondary)' }}
        >
          <input
            type="checkbox"
            checked={rememberChoice}
            onChange={(e) => setRememberChoice(e.target.checked)}
          />
          记住我的选择
        </label>
        <div className="flex gap-2 justify-end">
          <button
            onClick={() => onDecide(false)}
            className="px-4 py-2 rounded-xl text-xs transition-all hover:opacity-70"
            style={{ background: 'var(--bg)', color: 'var(--text)' }}
          >
            拒绝
          </button>
          <button
            onClick={() => onDecide(true)}
            className="px-4 py-2 rounded-xl text-xs transition-all hover:opacity-70"
            style={{ background: 'var(--accent)', color: '#fff' }}
          >
            允许
          </button>
        </div>
      </div>
    </div>
  )
}
