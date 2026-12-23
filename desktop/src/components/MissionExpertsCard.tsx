// 任务详情的协作专家卡片：显示当前任务绑定的专家，并支持按需要现场构建新专家加入本任务。
import { useState } from 'react'
import { forgeExpert, type ExpertInfo, type ExpertLLMRequest } from '../api-experts'
import { patchMission } from '../api'
import type { Mission } from '../api'

interface Props {
  mission: Mission
  experts: ExpertInfo[]
  llm?: ExpertLLMRequest
  onChanged: (mission?: Mission | null) => void
}

const BTN = 'px-2 py-1 rounded-lg text-[11px] disabled:opacity-50 cursor-pointer'

export default function MissionExpertsCard({ mission, experts, llm, onChanged }: Props) {
  const [showForge, setShowForge] = useState(false)
  const [name, setName] = useState('')
  const [role, setRole] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const ids = mission.expertIds?.length
    ? mission.expertIds
    : mission.expertId
      ? [mission.expertId]
      : []
  const nameOf = (id: string) => experts.find((e) => e.id === id)?.name || id

  const forge = async () => {
    if (!name.trim() || !role.trim()) {
      setErr('请填写角色名与职责描述')
      return
    }
    setBusy(true)
    setErr('')
    try {
      const { mission: updated } = await forgeExpert({
        name: name.trim(),
        role: role.trim(),
        llm: llm && llm.provider && llm.model ? llm : undefined,
        missionId: mission.id,
      })
      setName('')
      setRole('')
      setShowForge(false)
      onChanged(updated)
      return
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const remove = async (id: string) => {
    setBusy(true)
    try {
      const next = ids.filter((x) => x !== id)
      const updated = await patchMission(mission.id, { expert_ids: next })
      onChanged(updated)
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      className="rounded-xl p-3.5 space-y-2"
      style={{ background: 'var(--bg-secondary)' }}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="text-[11px] font-medium" style={{ color: 'var(--text-secondary)' }}>
          协作专家（{ids.length} 位）
        </div>
        <button
          type="button"
          className={BTN}
          style={{ background: 'var(--accent)', color: '#fff' }}
          onClick={() => setShowForge((v) => !v)}
          disabled={busy}
        >
          + 按需要构建专家
        </button>
      </div>

      {showForge && (
        <div
          className="p-2.5 rounded-lg border space-y-1.5"
          style={{ borderColor: 'var(--accent)', background: 'var(--bg)' }}
        >
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="角色名，如：悬疑小说家"
            className="w-full px-2 py-1.5 rounded text-xs border outline-none"
            style={{ background: 'var(--bg-secondary)', borderColor: 'var(--border)', color: 'var(--text)' }}
          />
          <textarea
            value={role}
            onChange={(e) => setRole(e.target.value)}
            rows={2}
            placeholder="这位专家负责什么、具备什么能力…"
            className="w-full px-2 py-1.5 rounded text-xs border outline-none resize-none"
            style={{ background: 'var(--bg-secondary)', borderColor: 'var(--border)', color: 'var(--text)' }}
          />
          <button
            type="button"
            className={BTN}
            style={{ background: 'var(--accent)', color: '#fff' }}
            onClick={() => void forge()}
            disabled={busy}
          >
            {busy ? '构建中…' : '构建并加入本任务'}
          </button>
          {err && (
            <div className="text-[10px]" style={{ color: 'var(--text-secondary)' }}>
              {err}
            </div>
          )}
        </div>
      )}

      {ids.length === 0 ? (
        <div className="text-xs" style={{ color: 'var(--text-tertiary)' }}>
          默认助手执行。点「+ 按需要构建专家」可现场内化一位专家加入本任务。
        </div>
      ) : (
        <div className="flex flex-wrap gap-1.5">
          {ids.map((id) => (
            <span
              key={id}
              className="inline-flex items-center gap-1.5 px-2 py-1 rounded-full text-xs"
              style={{ background: 'var(--bg)', color: 'var(--text)' }}
            >
              {nameOf(id)}
              <button
                type="button"
                onClick={() => void remove(id)}
                disabled={busy}
                title="从本任务移除"
                style={{ color: 'var(--text-tertiary)', lineHeight: 1 }}
              >
                ×
              </button>
            </span>
          ))}
        </div>
      )}
    </div>
  )
}
