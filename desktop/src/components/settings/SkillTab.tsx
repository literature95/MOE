import { useEffect, useState } from 'react'
import { type AppConfig, getActiveModel } from '../../store'
import {
  type Skill,
  type ExpertInfo,
  fetchExperts,
  compileExpert,
  refineExpert,
  rollbackExpert,
  evolveExpert,
} from '../../api'
import { SelfImprovingErmModal } from '../SelfImprovingErmModal'

export interface SkillTabProps {
  config: AppConfig
  setConfig: (c: Partial<AppConfig>) => void
  skills: Skill[]
}

// 专家（技能内化）：技能是训练材料；把技能蒸馏成一份内化手册直接注入系统提示。
// 一个会话只启用一个专家（单一专家），不再叠加多个 skills；上下文只承受一份手册。
export function SkillTab({ config, setConfig, skills }: SkillTabProps) {
  const [experts, setExperts] = useState<ExpertInfo[]>([])
  const [busy, setBusy] = useState<string | null>(null)
  const [message, setMessage] = useState('')
  const [notes, setNotes] = useState('')
  const [ermOpen, setErmOpen] = useState(false)
  const hasSelfImproving = skills.some((s) => /self-improving/i.test(s.name))

  useEffect(() => {
    let cancelled = false
    fetchExperts()
      .then((list) => {
        if (!cancelled) setExperts(list)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [])

  const activeModel = getActiveModel(config)
  const llm = activeModel
    ? {
        provider: activeModel.provider,
        base_url: activeModel.baseUrl,
        api_key: activeModel.apiKey,
        model: activeModel.model,
      }
    : undefined
  const expertOf = (skillName: string) => experts.find((e) => e.sourceSkill === skillName)
  const activeExpert = experts.find((e) => e.id === config.expertId)

  const refreshExperts = async () => {
    setExperts(await fetchExperts())
  }

  const handleCompile = async (skillName: string) => {
    setBusy(`compile:${skillName}`)
    setMessage('')
    try {
      const expert = await compileExpert(skillName, {
        llm: llm && llm.provider && llm.model ? llm : undefined,
      })
      await refreshExperts()
      setConfig({ expertId: expert.id, activeSkills: [] })
      setMessage(
        `已内化「${skillName}」为专家 v${expert.version}（${expert.prompt.length} 字），并设为当前专家。`
      )
    } catch (e) {
      setMessage('内化失败：' + (e instanceof Error ? e.message : String(e)))
    } finally {
      setBusy(null)
    }
  }

  const handleRefine = async (expert: ExpertInfo) => {
    if (!llm || !llm.provider || !llm.model) {
      setMessage('请先在「模型」页配置模型，再进化专家')
      return
    }
    if (!config.sessionId && !notes.trim()) {
      setMessage('当前没有对话记录，请先写一段补充经验再进化')
      return
    }
    setBusy(`refine:${expert.id}`)
    setMessage('')
    try {
      const next = await refineExpert(expert.id, {
        llm,
        sessionId: config.sessionId || undefined,
        notes: notes.trim() || undefined,
      })
      await refreshExperts()
      if (next.version === expert.version) {
        setMessage('专家没有变化（判定本次材料不改变手册）')
      } else {
        setMessage(`专家已进化到 v${next.version}（${next.prompt.length} 字）`)
        setNotes('')
      }
    } catch (e) {
      setMessage('进化失败：' + (e instanceof Error ? e.message : String(e)))
    } finally {
      setBusy(null)
    }
  }

  const handleRollback = async (expert: ExpertInfo, version: number) => {
    setBusy(`rollback:${expert.id}`)
    setMessage('')
    try {
      const next = await rollbackExpert(expert.id, version)
      await refreshExperts()
      setMessage(`已回滚到 v${version} 的内容（生成新版本 v${next.version}）`)
    } catch (e) {
      setMessage('回滚失败：' + (e instanceof Error ? e.message : String(e)))
    } finally {
      setBusy(null)
    }
  }

  const handleEvolve = async (expert: ExpertInfo) => {
    if (!llm || !llm.provider || !llm.model) {
      setMessage('请先在「模型」页配置模型，再进化专家')
      return
    }
    if (!config.sessionId && !notes.trim()) {
      setMessage('当前没有对话记录，请先写一段补充经验再进化')
      return
    }
    setBusy(`evolve:${expert.id}`)
    setMessage('')
    try {
      const res = await evolveExpert(expert.id, {
        llm,
        sessionId: config.sessionId || undefined,
        notes: notes.trim() || undefined,
      })
      await refreshExperts()
      setMessage(
        res.applied
          ? `评测进化已采纳：${expert.name} v${res.expert.version}（${res.reason}）`
          : `候选未采纳：${res.reason}`
      )
    } catch (e) {
      setMessage('评测进化失败：' + (e instanceof Error ? e.message : String(e)))
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="space-y-3">
      <div className="text-xs font-medium" style={{ color: 'var(--text-tertiary)' }}>
        专家（技能内化）
      </div>

      <div
        className="p-3 rounded-xl border text-xs space-y-1.5"
        style={{ background: 'var(--card-bg)', borderColor: 'var(--border)' }}
      >
        {activeExpert ? (
          <>
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="font-medium" style={{ color: 'var(--text)' }}>
                  当前专家：{activeExpert.name}
                </div>
                <div style={{ color: 'var(--text-tertiary)' }}>
                  v{activeExpert.version} · 手册 {activeExpert.prompt.length} 字 ·{' '}
                  {activeExpert.promptNote || '内化'}
                </div>
                <div style={{ color: 'var(--text-tertiary)' }}>
                  评测用例 {activeExpert.cases?.length || 0} 条
                  {activeExpert.evolutionLog?.length
                    ? ` · 最近进化：${
                        activeExpert.evolutionLog[activeExpert.evolutionLog.length - 1].applied
                          ? '已采纳'
                          : '已拒绝'
                      }（${activeExpert.evolutionLog[activeExpert.evolutionLog.length - 1].reason}）`
                    : ''}
                </div>
              </div>
              <button
                onClick={() => {
                  setConfig({ expertId: '' })
                  setMessage('已取消专家（回到旧技能模式）')
                }}
                className="shrink-0 px-2 py-1 rounded-lg"
                style={{ background: 'var(--bg-secondary)', color: 'var(--text-secondary)' }}
              >
                取消
              </button>
            </div>
            <details>
              <summary className="cursor-pointer" style={{ color: 'var(--accent)' }}>
                查看内化手册
              </summary>
              <pre
                className="mt-1 p-2 rounded-lg max-h-48 overflow-auto whitespace-pre-wrap break-words text-[10px]"
                style={{ background: 'var(--bg-secondary)', color: 'var(--text)' }}
              >
                {activeExpert.prompt}
              </pre>
            </details>
            <label className="flex items-start gap-1.5 pt-1 cursor-pointer">
              <input
                type="checkbox"
                checked={config.expertAutoEvolve}
                onChange={(e) => setConfig({ expertAutoEvolve: e.target.checked })}
              />
              <span style={{ color: 'var(--text-secondary)' }}>
                自动进化：对话出现错误/用户纠正信号时后台带评测门禁进化（需已有评测用例）
              </span>
            </label>
          </>
        ) : (
          <div style={{ color: 'var(--text-tertiary)' }}>
            {config.activeSkills.length > 0
              ? `未启用专家（旧技能模式：已挂 ${config.activeSkills.length} 个技能，上下文负担较重）`
              : '未启用专家。点击下方技能「内化」即可训练成专家（单选，只注入一份内化手册）。'}
          </div>
        )}
      </div>

      <textarea
        value={notes}
        onChange={(e) => setNotes(e.target.value)}
        rows={2}
        placeholder="可选：补充经验/纠偏，会与最近对话一起用于「用对话进化」专家"
        className="w-full px-2.5 py-2 rounded-lg border text-xs resize-none"
        style={{ background: 'var(--bg)', color: 'var(--text)', borderColor: 'var(--border)' }}
      />

      {message && (
        <div
          className="text-[11px] p-2 rounded-lg whitespace-pre-wrap break-words"
          style={{ background: 'var(--bg-secondary)', color: 'var(--text-secondary)' }}
        >
          {message}
        </div>
      )}

      {!hasSelfImproving && (
        <div className="p-3 rounded-xl border text-xs flex items-center justify-between gap-2" style={{ background: 'var(--card-bg)', borderColor: 'var(--border)' }}>
          <span style={{ color: 'var(--text-secondary)' }}>self-improving ERM 实体关系只读审计视图</span>
          <button
            onClick={() => setErmOpen(true)}
            className="shrink-0 px-2.5 py-1 rounded-lg font-medium"
            style={{ background: 'rgba(168,130,255,0.16)', color: 'var(--accent)' }}
          >
            ERM 关系图
          </button>
        </div>
      )}

      {skills.length === 0 && (
        <div className="text-xs" style={{ color: 'var(--text-tertiary)' }}>
          暂无技能可作为训练材料
        </div>
      )}

      {skills.map((s) => {
        const expert = expertOf(s.name)
        const isActive = !!expert && config.expertId === expert.id
        const isSelfImproving = /self-improving/i.test(s.name)
        return (
          <div
            key={s.name}
            className="p-3 rounded-xl border text-xs"
            style={{
              background: isActive ? 'var(--accent)' : 'var(--card-bg)',
              borderColor: 'var(--border)',
              color: isActive ? '#fff' : 'var(--text)',
            }}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium truncate">{s.name}</span>
              {isActive ? (
                <span
                  className="shrink-0 px-1.5 py-0.5 rounded-full text-[10px]"
                  style={{ background: 'rgba(255,255,255,0.2)' }}
                >
                  当前专家
                </span>
              ) : expert ? (
                <span className="shrink-0 text-[10px] opacity-70">已内化 v{expert.version}</span>
              ) : (
                <span className="shrink-0 text-[10px] opacity-70">未内化</span>
              )}
            </div>
            <div className="mt-1 opacity-80">{s.description}</div>
            {expert && (
              <div className="mt-1 opacity-70 text-[10px]">
                {expert.prompt.length} 字 · 更新 {expert.updatedAt.slice(0, 10)}
                {expert.cases?.length
                  ? ` · 评测用例 ${expert.cases.length} 条`
                  : ' · 暂无评测用例（LLM 重新内化会自动出题）'}
              </div>
            )}
            <div className="flex flex-wrap gap-1.5 mt-2">
              <button
                onClick={() => handleCompile(s.name)}
                disabled={busy !== null}
                className="px-2 py-1 rounded-lg disabled:opacity-50"
                style={{
                  background: isActive ? 'rgba(255,255,255,0.2)' : 'var(--bg-secondary)',
                  color: isActive ? '#fff' : 'var(--text)',
                }}
              >
                {busy === `compile:${s.name}` ? '内化中…' : expert ? '重新内化' : '内化为专家'}
              </button>
              {expert && !isActive && (
                <button
                  onClick={() => {
                    setConfig({ expertId: expert.id, activeSkills: [] })
                    setMessage(`已切换到专家「${expert.name}」v${expert.version}`)
                  }}
                  disabled={busy !== null}
                  className="px-2 py-1 rounded-lg disabled:opacity-50"
                  style={{ background: 'var(--bg-secondary)', color: 'var(--text)' }}
                >
                  设为当前专家
                </button>
              )}
              {expert && (
                <button
                  onClick={() => handleRefine(expert)}
                  disabled={busy !== null}
                  className="px-2 py-1 rounded-lg disabled:opacity-50"
                  style={{
                    background: isActive ? 'rgba(255,255,255,0.2)' : 'var(--bg-secondary)',
                    color: isActive ? '#fff' : 'var(--text)',
                  }}
                >
                  {busy === `refine:${expert.id}` ? '进化中…' : '用对话进化'}
                </button>
              )}
              {expert && (
                <button
                  onClick={() => handleEvolve(expert)}
                  disabled={busy !== null}
                  className="px-2 py-1 rounded-lg disabled:opacity-50"
                  style={{
                    background: isActive ? 'rgba(255,255,255,0.2)' : 'var(--bg-secondary)',
                    color: isActive ? '#fff' : 'var(--text)',
                  }}
                >
                {busy === `evolve:${expert.id}` ? '评测中…' : '评测进化'}
              </button>
              )}
              {isSelfImproving && (
                <button
                  onClick={() => setErmOpen(true)}
                  className="px-2 py-1 rounded-lg font-medium"
                  style={{
                    background: isActive ? 'rgba(255,255,255,0.2)' : 'rgba(168,130,255,0.16)',
                    color: isActive ? '#fff' : 'var(--accent)',
                  }}
                  title="打开 self-improving 的 ERM 实体关系只读审计图谱（Obsidian 原生图谱风格）"
                >
                  ERM 关系图
                </button>
              )}
            </div>
            {expert?.history?.length ? (
              <div className="flex items-center gap-1 mt-1.5 flex-wrap text-[10px] opacity-80">
                <span>回滚到：</span>
                {expert.history.map((h) => (
                  <button
                    key={h.version}
                    title={h.note}
                    onClick={() => handleRollback(expert, h.version)}
                    disabled={busy !== null}
                    className="px-1.5 py-0.5 rounded disabled:opacity-50"
                    style={{
                      background: isActive ? 'rgba(255,255,255,0.2)' : 'var(--bg-secondary)',
                    }}
                  >
                    v{h.version}
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        )
      })}
      {ermOpen && <SelfImprovingErmModal onClose={() => setErmOpen(false)} />}
    </div>
  )
}
