// 任务协作专家选择器：多选已内化专家 + 按角色现场构建新专家并加入选择。
// 体现「一个任务可多个专家协作」「需要什么专家就构建什么专家」。
import { useState } from 'react'
import {
  forgeExpert,
  type ExpertInfo,
  type ExpertLLMRequest,
} from '../api-experts'

interface Props {
  experts: ExpertInfo[]
  value: string[]
  onChange: (ids: string[]) => void
  llm?: ExpertLLMRequest
  onForged?: (expert: ExpertInfo) => void
  missionId?: string
}

const BTN = 'px-2 py-1 rounded-lg text-[11px] disabled:opacity-50 cursor-pointer'

export default function TaskExpertPicker({
  experts,
  value,
  onChange,
  llm,
  onForged,
  missionId,
}: Props) {
  const [showForge, setShowForge] = useState(false)
  const [name, setName] = useState('')
  const [role, setRole] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  const toggle = (id: string) => {
    onChange(value.includes(id) ? value.filter((x) => x !== id) : [...value, id])
  }

  const forge = async () => {
    if (!name.trim() || !role.trim()) {
      setErr('请填写角色名与职责描述')
      return
    }
    setBusy(true)
    setErr('')
    try {
      const { expert } = await forgeExpert({
        name: name.trim(),
        role: role.trim(),
        llm: llm && llm.provider && llm.model ? llm : undefined,
        missionId,
      })
      onForged?.(expert)
      if (!missionId && !value.includes(expert.id)) onChange([...value, expert.id])
      setName('')
      setRole('')
      setShowForge(false)
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      className="rounded-lg border p-2 space-y-2 max-h-40 overflow-y-auto"
      style={{ borderColor: 'var(--border)', background: 'var(--bg)' }}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
          协作专家（可多选，留空为默认助手）
        </span>
        <button
          type="button"
          className={BTN}
          style={{ background: 'var(--bg-secondary)', color: 'var(--text)' }}
          onClick={() => setShowForge((v) => !v)}
        >
          + 构建新专家
        </button>
      </div>

      {showForge && (
        <div
          className="p-2 rounded-lg border space-y-1.5"
          style={{ borderColor: 'var(--accent)', background: 'var(--bg-secondary)' }}
        >
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="角色名，如：悬疑小说家"
            className="w-full px-2 py-1 rounded text-xs border outline-none"
            style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
          />
          <textarea
            value={role}
            onChange={(e) => setRole(e.target.value)}
            rows={2}
            placeholder="这位专家负责什么、具备什么能力…"
            className="w-full px-2 py-1 rounded text-xs border outline-none resize-none"
            style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
          />
          <button
            type="button"
            className={BTN}
            style={{ background: 'var(--accent)', color: '#fff' }}
            onClick={() => void forge()}
            disabled={busy}
          >
            {busy ? '构建中…' : '构建并加入'}
          </button>
          {err && (
            <div className="text-[10px]" style={{ color: 'var(--text-secondary)' }}>
              {err}
            </div>
          )}
        </div>
      )}

      <div className="space-y-1">
        {experts.length === 0 ? (
          <div className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
            暂无已内化专家，点「+ 构建新专家」现场创建。
          </div>
        ) : (
          experts.map((e) => {
            const on = value.includes(e.id)
            return (
              <label
                key={e.id}
                className="flex items-center gap-2 px-1.5 py-1 rounded cursor-pointer text-xs"
                style={{ background: on ? 'var(--bg-secondary)' : 'transparent' }}
              >
                <input type="checkbox" checked={on} onChange={() => toggle(e.id)} />
                <span className="truncate">{e.name}</span>
                <span className="text-[10px] ml-auto" style={{ color: 'var(--text-tertiary)' }}>
                  v{e.version}
                </span>
              </label>
            )
          })
        )}
      </div>
    </div>
  )
}
