// 专家库（主 tab「专家」）：专家是拥有内化知识与能力的角色，回答「谁来做」，与「任务」分离。
// 左栏列出所有已内化专家（含当前对话专家标记），右栏展示选中专家的内化手册、能力、关联任务与培养操作。
// 支持：从技能内化、按角色现场构建（forge）、设为当前对话专家、用对话进化、评测门禁进化、版本历史/回滚、删除。
import { useCallback, useEffect, useMemo, useState } from 'react'
import { getActiveModel, type AppConfig } from '../store'
import {
  fetchSkills,
  fetchMissions,
  type Skill,
  type Mission,
} from '../api'
import {
  fetchExperts,
  compileExpert,
  forgeExpert,
  refineExpert,
  rollbackExpert,
  evolveExpert,
  deleteExpertApi,
  type ExpertInfo,
} from '../api-experts'
import { useResizablePanel } from '../hooks/useResizablePanel'
import { LEFT_PANEL_DEFAULT_WIDTH, LEFT_PANEL_MIN_WIDTH } from '../constants'
import ResizeHandle from '../components/ResizeHandle'

interface Props {
  config: AppConfig
  setConfig: (c: Partial<AppConfig>) => void
  visible: boolean
}

const BTN =
  'px-2.5 py-1.5 rounded-lg text-xs transition-colors disabled:opacity-50 cursor-pointer'

export default function ExpertLibraryPage({ config, setConfig, visible }: Props) {
  const { width: leftWidth, onResizeStart: onLeftResizeStart } = useResizablePanel({
    initialWidth: LEFT_PANEL_DEFAULT_WIDTH,
    minWidth: LEFT_PANEL_MIN_WIDTH,
    side: 'left',
  })
  const [experts, setExperts] = useState<ExpertInfo[]>([])
  const [skills, setSkills] = useState<Skill[]>([])
  const [missions, setMissions] = useState<Mission[]>([])
  const [selectedId, setSelectedId] = useState<string>('')
  const [busy, setBusy] = useState<string | null>(null)
  const [message, setMessage] = useState('')
  const [notes, setNotes] = useState('')
  const [showForge, setShowForge] = useState(false)
  const [forgeName, setForgeName] = useState('')
  const [forgeRole, setForgeRole] = useState('')

  const activeModel = getActiveModel(config)
  const llm = activeModel
    ? {
        provider: activeModel.provider,
        base_url: activeModel.baseUrl,
        api_key: activeModel.apiKey,
        model: activeModel.model,
      }
    : undefined

  const refresh = useCallback(async () => {
    const [ex, sk, ms] = await Promise.all([
      fetchExperts().catch(() => [] as ExpertInfo[]),
      fetchSkills().catch(() => [] as Skill[]),
      fetchMissions().catch(() => [] as Mission[]),
    ])
    setExperts(ex)
    setSkills(sk)
    setMissions(ms)
    setSelectedId((prev) => (ex.some((e) => e.id === prev) ? prev : ex[0]?.id || ''))
  }, [])

  useEffect(() => {
    if (visible) void refresh()
  }, [visible, refresh])

  const selected = useMemo(
    () => experts.find((e) => e.id === selectedId) || null,
    [experts, selectedId]
  )
  const relatedMissions = useMemo(
    () =>
      selected
        ? missions.filter((m) => m.expertIds?.includes(selected.id) || m.expertId === selected.id)
        : [],
    [missions, selected]
  )
  const uninternalizedSkills = useMemo(
    () => skills.filter((s) => !experts.some((e) => e.sourceSkill === s.name)),
    [skills, experts]
  )

  const act = async (key: string, fn: () => Promise<void>) => {
    setBusy(key)
    setMessage('')
    try {
      await fn()
      await refresh()
    } catch (e) {
      setMessage('操作失败：' + (e instanceof Error ? e.message : String(e)))
    } finally {
      setBusy(null)
    }
  }

  const handleCompile = (skillName: string) =>
    act(`compile:${skillName}`, async () => {
      const expert = await compileExpert(skillName, {
        llm: llm && llm.provider && llm.model ? llm : undefined,
      })
      setConfig({ expertId: expert.id, activeSkills: [] })
      setSelectedId(expert.id)
      setMessage(`已把技能「${skillName}」内化为专家 v${expert.version}，并设为当前对话专家。`)
    })

  const handleForge = () =>
    act('forge', async () => {
      const name = forgeName.trim()
      const role = forgeRole.trim()
      if (!name || !role) {
        setMessage('请填写角色名与职责描述')
        return
      }
      const { expert } = await forgeExpert({
        name,
        role,
        llm: llm && llm.provider && llm.model ? llm : undefined,
      })
      setForgeName('')
      setForgeRole('')
      setShowForge(false)
      setSelectedId(expert.id)
      setMessage(`已按角色构建专家「${expert.name}」v${expert.version}（${expert.prompt.length} 字）。`)
    })

  const handleRefine = (e: ExpertInfo) =>
    act(`refine:${e.id}`, async () => {
      if (!llm?.provider || !llm?.model) throw new Error('请先在「模型」页配置对话模型')
      const next = await refineExpert(e.id, {
        llm,
        notes: notes.trim() || undefined,
      })
      setMessage(
        next.version === e.version
          ? '专家手册没有变化。'
          : `已进化到 v${next.version}（${next.prompt.length} 字）。`
      )
    })

  const handleEvolve = (e: ExpertInfo) =>
    act(`evolve:${e.id}`, async () => {
      if (!llm?.provider || !llm?.model) throw new Error('请先在「模型」页配置对话模型')
      const r = await evolveExpert(e.id, { llm, notes: notes.trim() || undefined })
      setMessage(
        r.applied
          ? `评测门禁通过，已采纳 v${r.expert.version}（${r.candidatePassed}/${r.total}）。`
          : `候选未通过门禁，保留 v${e.version}：${r.reason}`
      )
    })

  const handleRollback = (e: ExpertInfo, version: number) =>
    act(`rollback:${e.id}:${version}`, async () => {
      const next = await rollbackExpert(e.id, version)
      setMessage(`已回滚到 v${version} 的内容，生成新版本 v${next.version}。`)
    })

  const handleDelete = (e: ExpertInfo) =>
    act(`delete:${e.id}`, async () => {
      await deleteExpertApi(e.id)
      if (config.expertId === e.id) setConfig({ expertId: '' })
      setMessage(`已删除专家「${e.name}」。`)
    })

  return (
    <div
      className="flex-1 flex overflow-hidden min-h-0"
      style={{ display: visible ? 'flex' : 'none' }}
    >
      <aside
        className="shrink-0 border-r relative flex flex-col overflow-hidden"
        style={{ width: leftWidth, borderColor: 'var(--border)', background: 'var(--bg-secondary)' }}
      >
        <ResizeHandle onMouseDown={onLeftResizeStart} />
        <div
          className="px-3 py-3 border-b shrink-0 flex items-center justify-between"
          style={{ borderColor: 'var(--border)' }}
        >
          <div>
            <div className="text-sm font-medium">专家库</div>
            <div className="text-[10px] mt-1" style={{ color: 'var(--text-tertiary)' }}>
              {experts.length} 位专家 · 内化知识与能力
            </div>
          </div>
          <button
            className={BTN}
            style={{ background: 'var(--accent)', color: '#fff' }}
            onClick={() => setShowForge((v) => !v)}
            disabled={busy !== null}
          >
            + 构建
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-2 space-y-1">
          {showForge && (
            <div
              className="p-2.5 rounded-xl border space-y-2"
              style={{ background: 'var(--card-bg)', borderColor: 'var(--accent)' }}
            >
              <div className="text-xs font-medium">按角色现场构建专家</div>
              <input
                value={forgeName}
                onChange={(e) => setForgeName(e.target.value)}
                placeholder="角色名，如：悬疑小说家"
                className="w-full px-2 py-1.5 rounded-lg text-xs border outline-none"
                style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
              />
              <textarea
                value={forgeRole}
                onChange={(e) => setForgeRole(e.target.value)}
                rows={3}
                placeholder="这位专家负责什么、具备什么能力、按什么风格做事…"
                className="w-full px-2 py-1.5 rounded-lg text-xs border outline-none resize-none"
                style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
              />
              <button
                className={BTN + ' w-full'}
                style={{ background: 'var(--accent)', color: '#fff' }}
                onClick={() => void handleForge()}
                disabled={busy !== null}
              >
                {busy === 'forge' ? '构建中…' : '构建专家'}
              </button>
            </div>
          )}

          {experts.length === 0 ? (
            <div className="px-2 py-6 text-center text-xs" style={{ color: 'var(--text-tertiary)' }}>
              还没有专家。可从下方技能内化，或点「+ 构建」按角色创建。
            </div>
          ) : (
            experts.map((e) => {
              const on = e.id === selectedId
              const isCurrent = config.expertId === e.id
              const taskCount = missions.filter(
                (m) => m.expertIds?.includes(e.id) || m.expertId === e.id
              ).length
              return (
                <button
                  key={e.id}
                  onClick={() => setSelectedId(e.id)}
                  className="w-full text-left px-2.5 py-2 rounded-lg transition-all"
                  style={{
                    background: on ? 'var(--accent)' : 'transparent',
                    color: on ? '#fff' : 'var(--text)',
                  }}
                >
                  <div className="flex items-center justify-between gap-1">
                    <span className="text-xs font-medium truncate">{e.name}</span>
                    {isCurrent ? (
                      <span
                        className="shrink-0 text-[10px] px-1.5 py-0.5 rounded-full"
                        style={{ background: 'rgba(255,255,255,0.2)' }}
                      >
                        当前
                      </span>
                    ) : (
                      <span
                        className="shrink-0 text-[10px]"
                        style={{ color: on ? '#ffffffaa' : 'var(--text-tertiary)' }}
                      >
                        v{e.version}
                      </span>
                    )}
                  </div>
                  <div
                    className="text-[10px] mt-0.5 line-clamp-2 leading-relaxed"
                    style={{ color: on ? '#ffffffbb' : 'var(--text-tertiary)' }}
                  >
                    {e.description || e.prompt.slice(0, 70)}
                  </div>
                  <div
                    className="text-[10px] mt-1"
                    style={{ color: on ? '#ffffffaa' : 'var(--text-tertiary)' }}
                  >
                    手册 {e.prompt.length} 字 · {taskCount} 个任务
                  </div>
                </button>
              )
            })
          )}

          {uninternalizedSkills.length > 0 && (
            <div className="pt-2">
              <div
                className="px-2.5 py-1 text-[10px] font-medium"
                style={{ color: 'var(--text-tertiary)' }}
              >
                可内化的技能（训练材料）
              </div>
              {uninternalizedSkills.map((s) => (
                <div
                  key={s.name}
                  className="px-2.5 py-2 rounded-lg flex items-center justify-between gap-2"
                  style={{ background: 'var(--card-bg)' }}
                >
                  <div className="min-w-0">
                    <div className="text-xs truncate">{s.name}</div>
                    <div
                      className="text-[10px] truncate"
                      style={{ color: 'var(--text-tertiary)' }}
                    >
                      {s.description}
                    </div>
                  </div>
                  <button
                    className={BTN + ' shrink-0'}
                    style={{ background: 'var(--bg-secondary)', color: 'var(--text)' }}
                    onClick={() => void handleCompile(s.name)}
                    disabled={busy !== null}
                  >
                    {busy === `compile:${s.name}` ? '内化中…' : '内化'}
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>

        <div
          className="px-3 py-2 text-[10px] border-t leading-relaxed"
          style={{ borderColor: 'var(--border)', color: 'var(--text-tertiary)' }}
        >
          专家 = 内化知识与能力；任务 = 目标与验收。一个任务可同时由多位专家协作。
        </div>
      </aside>

      <div className="flex-1 overflow-y-auto min-w-0">
        {selected ? (
          <div className="max-w-3xl mx-auto p-6 space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div>
                <div className="text-base font-semibold">{selected.name}</div>
                <div className="text-xs mt-1" style={{ color: 'var(--text-tertiary)' }}>
                  {selected.sourceSkill
                    ? `内化手册 · 从技能「${selected.sourceSkill}」蒸馏`
                    : `按需构建 · ${selected.promptNote || 'forge'} · v${selected.version}`}
                </div>
                <div className="text-[11px] mt-1 font-mono" style={{ color: 'var(--text-tertiary)' }}>
                  派发名 {`expert:${selected.id}`} · 可被 agent 工具或任务子 Agent 加载使用
                </div>
              </div>
              {config.expertId === selected.id ? (
                <span
                  className="shrink-0 text-[11px] px-2.5 py-1 rounded-full"
                  style={{ background: 'var(--bg-secondary)', color: 'var(--accent)' }}
                >
                  当前对话专家
                </span>
              ) : null}
            </div>

            <div className="flex flex-wrap gap-2">
              {config.expertId !== selected.id && (
                <button
                  className={BTN}
                  style={{ border: '0.5px solid var(--accent)', color: 'var(--accent)' }}
                  onClick={() => {
                    setConfig({ expertId: selected.id, activeSkills: [] })
                    setMessage(`已设为当前对话专家「${selected.name}」。`)
                  }}
                >
                  设为对话专家
                </button>
              )}
              <button
                className={BTN}
                style={{ background: 'var(--bg-secondary)', color: 'var(--text)' }}
                onClick={() => void handleRefine(selected)}
                disabled={busy !== null || !llm?.provider}
              >
                {busy === `refine:${selected.id}` ? '进化中…' : '用对话进化'}
              </button>
              <button
                className={BTN}
                style={{ background: 'var(--bg-secondary)', color: 'var(--text)' }}
                onClick={() => void handleEvolve(selected)}
                disabled={busy !== null || !llm?.provider}
              >
                {busy === `evolve:${selected.id}` ? '评测中…' : '评测门禁进化'}
              </button>
              <button
                className={BTN}
                style={{ background: 'var(--bg-secondary)', color: 'var(--text-secondary)' }}
                onClick={() => void handleDelete(selected)}
                disabled={busy !== null}
              >
                删除
              </button>
            </div>

            <div>
              <label
                className="block text-xs mb-1.5"
                style={{ color: 'var(--text-secondary)' }}
              >
                补充经验 / 纠偏（用于「用对话进化」与「评测门禁进化」，可选）
              </label>
              <textarea
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                rows={2}
                placeholder="例如：结尾要留悬念；对白不要太长…"
                className="w-full px-3 py-2 rounded-lg text-xs border outline-none resize-none"
                style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
              />
            </div>

            {message && (
              <div
                className="text-xs p-2.5 rounded-lg whitespace-pre-wrap"
                style={{ background: 'var(--bg-secondary)', color: 'var(--text-secondary)' }}
              >
                {message}
              </div>
            )}

            <div>
              <div className="text-xs font-medium mb-2">内化手册（注入系统提示的知识与准则）</div>
              <pre
                className="p-3 rounded-xl border whitespace-pre-wrap break-words text-xs leading-relaxed max-h-96 overflow-auto"
                style={{
                  background: 'var(--card-bg)',
                  borderColor: 'var(--border)',
                  color: 'var(--text)',
                }}
              >
                {selected.prompt}
              </pre>
            </div>

            <div className="grid grid-cols-3 gap-3">
              <div className="rounded-xl p-3" style={{ background: 'var(--bg-secondary)' }}>
                <div className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                  版本
                </div>
                <div className="text-lg font-medium mt-0.5">v{selected.version}</div>
              </div>
              <div className="rounded-xl p-3" style={{ background: 'var(--bg-secondary)' }}>
                <div className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                  评测用例
                </div>
                <div className="text-lg font-medium mt-0.5">{selected.cases?.length || 0} 条</div>
              </div>
              <div className="rounded-xl p-3" style={{ background: 'var(--bg-secondary)' }}>
                <div className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                  关联任务
                </div>
                <div className="text-lg font-medium mt-0.5">{relatedMissions.length} 个</div>
              </div>
            </div>

            {relatedMissions.length > 0 && (
              <div>
                <div className="text-xs font-medium mb-2">参与的任务</div>
                <div className="space-y-1.5">
                  {relatedMissions.map((m) => (
                    <div
                      key={m.id}
                      className="px-3 py-2 rounded-lg border flex items-center justify-between gap-2 text-xs"
                      style={{ background: 'var(--card-bg)', borderColor: 'var(--border)' }}
                    >
                      <span className="truncate">{m.title}</span>
                      <span style={{ color: 'var(--text-tertiary)' }}>{m.status}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {!!selected.history?.length && (
              <details>
                <summary className="text-xs cursor-pointer" style={{ color: 'var(--accent)' }}>
                  版本历史（{selected.history.length}）
                </summary>
                <div className="mt-2 space-y-1.5">
                  {[...selected.history].reverse().map((h) => (
                    <div
                      key={h.version}
                      className="px-3 py-2 rounded-lg border flex items-center justify-between gap-2 text-xs"
                      style={{ background: 'var(--card-bg)', borderColor: 'var(--border)' }}
                    >
                      <span>
                        v{h.version} · {h.note || '内化'} · {h.at.slice(0, 10)}
                      </span>
                      <button
                        className={BTN}
                        style={{ background: 'var(--bg-secondary)', color: 'var(--text)' }}
                        onClick={() => void handleRollback(selected, h.version)}
                        disabled={busy !== null}
                      >
                        回滚到此版
                      </button>
                    </div>
                  ))}
                </div>
              </details>
            )}
          </div>
        ) : (
          <div className="h-full flex items-center justify-center text-sm" style={{ color: 'var(--text-tertiary)' }}>
            从技能内化一位专家，或按角色现场构建。
          </div>
        )}
      </div>
    </div>
  )
}
