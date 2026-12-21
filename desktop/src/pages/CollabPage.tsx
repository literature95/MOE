import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Search,
  X,
  Play,
  Pause,
  RotateCw,
  Send,
  Bot,
  AlertCircle,
  MessageSquare,
  Zap,
  Activity,
  ListTodo,
  ChevronRight,
  Timer,
  CheckCircle2,
  ArrowUpRight,
} from 'lucide-react'
import {
  fetchMissions,
  fetchExperts,
  fetchMission,
  fetchMissionInbox,
  pauseMission,
  resumeMission,
  runMissionNow,
  respondMission,
  type Mission,
  type MissionEvent,
  type ExpertInfo,
  type MissionStatus,
} from '../api'
import type { AppConfig } from '../store'

interface Props {
  config: AppConfig
  visible: boolean
}

const STATUS_META: Record<MissionStatus, { label: string; color: string }> = {
  draft: { label: '草稿', color: '#71717a' },
  active: { label: '就绪', color: '#4d6bfe' },
  running: { label: '正在执行', color: '#f59e0b' },
  waiting: { label: '等待', color: '#0ea5e9' },
  needs_user: { label: '等你回复', color: '#f97316' },
  paused: { label: '已暂停', color: '#a1a1aa' },
  done: { label: '已完成', color: '#22c55e' },
  blocked: { label: '受阻', color: '#ef4444' },
  failed: { label: '失败', color: '#ef4444' },
}

function fmtTime(iso?: string): string {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

function fmtDur(ms: number): string {
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))} 秒`
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)} 分钟`
  if (ms < 86_400_000) return `${+(ms / 3_600_000).toFixed(1)} 小时`
  return `${+(ms / 86_400_000).toFixed(1)} 天`
}

function elapsed(m: Mission): string {
  const base = m.lastRunAt || m.createdAt
  if (!base) return '—'
  const t = Date.parse(base)
  if (Number.isNaN(t)) return '—'
  return fmtDur(Math.max(0, Date.now() - t))
}

interface EventLine {
  key: string
  icon: string
  text: string
  color: string
  at?: string
}

function summarize(e: MissionEvent, idx: number): EventLine | null {
  const s = (k: string) => (e[k] == null ? '' : String(e[k]))
  const at = s('at') || undefined
  switch (e.type) {
    case 'spawn':
      return {
        key: `sp-${idx}`,
        icon: '⑂',
        text: `派生 ${s('title') || s('childId')}${s('workspace') ? ` · ${s('workspace')}` : ''}`,
        color: 'var(--accent)',
        at,
      }
    case 'milestone': {
      const val = e.value == null || e.value === '' ? '' : Number(e.value)
      const vn =
        Number.isFinite(val) && Number(val) > 0
          ? ` · ${Number(val).toLocaleString()}${s('unit')}`
          : ''
      return {
        key: `ms-${idx}`,
        icon: '★',
        text: `里程碑 · ${s('label')}${vn}`,
        color: '#4d6bfe',
        at,
      }
    }
    case 'escalation':
      return {
        key: `es-${idx}`,
        icon: '!',
        text: `请求协助 · ${(s('question') || s('reason') || s('text') || '需要你拍板').slice(0, 120)}`,
        color: '#f97316',
        at,
      }
    case 'status': {
      const st = s('status')
      const meta = STATUS_META[st as MissionStatus]
      return {
        key: `st-${idx}`,
        icon: '●',
        text: `状态 → ${meta?.label || st}${s('reason') ? ` · ${s('reason')}` : ''}`,
        color: meta?.color || '#71717a',
        at,
      }
    }
    case 'turn_end':
      return {
        key: `te-${idx}`,
        icon: '›',
        text: s('reply').slice(0, 200) || '完成一轮',
        color: 'var(--text-secondary)',
        at,
      }
    case 'verdict':
      return {
        key: `vd-${idx}`,
        icon: '✓',
        text: `判定 · ${s('reason') || s('verdict') || '已评估'}`.slice(0, 160),
        color: '#22c55e',
        at,
      }
    case 'gate':
      return {
        key: `gt-${idx}`,
        icon: '◇',
        text: `门禁${s('ok') === 'true' ? '通过' : '未过'}${s('id') ? ` · ${s('id')}` : ''}`,
        color: s('ok') === 'true' ? '#22c55e' : '#ef4444',
        at,
      }
    default:
      return null
  }
}

export default function CollabPage({ visible }: Props) {
  const [missions, setMissions] = useState<Mission[]>([])
  const [experts, setExperts] = useState<ExpertInfo[]>([])
  const [details, setDetails] = useState<Record<string, MissionEvent[]>>({})
  const [openIds, setOpenIds] = useState<string[]>([])
  const [activeId, setActiveId] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [replies, setReplies] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const loadList = useCallback(async () => {
    try {
      const [ms, ex, ib] = await Promise.all([fetchMissions(), fetchExperts(), fetchMissionInbox()])
      setMissions(ms)
      setExperts(ex)
      // 收件箱里 needs_user 的任务置顶
      const urgent = new Set(ib.map((x) => x.mission_id))
      setMissions((prev) =>
        [...prev].sort((a, b) => Number(urgent.has(b.id)) - Number(urgent.has(a.id)))
      )
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [])

  const loadDetails = useCallback(async (ids: string[]) => {
    if (!ids.length) return
    await Promise.all(
      ids.map(async (id) => {
        try {
          const d = await fetchMission(id)
          setDetails((prev) => {
            const old = prev[id]
            if (
              old &&
              old.length === d.events.length &&
              old[old.length - 1]?.at === d.events[d.events.length - 1]?.at
            ) {
              return prev
            }
            return { ...prev, [id]: d.events }
          })
        } catch (_e) {
          /* 面板打开期间任务可能被删除 */
        }
      })
    )
  }, [])

  useEffect(() => {
    if (!visible) return
    void loadList()
    const timer = setInterval(() => {
      void loadList()
      void loadDetails(openIds)
    }, 4000)
    return () => clearInterval(timer)
  }, [visible, loadList, loadDetails, openIds])

  useEffect(() => {
    if (visible && openIds.length) void loadDetails(openIds)
  }, [visible, openIds, loadDetails])

  const expertName = useCallback(
    (id?: string) => {
      if (!id) return '默认专家'
      return experts.find((e) => e.id === id)?.name || id.slice(0, 12)
    },
    [experts]
  )

  const openPanel = (id: string) => {
    setOpenIds((prev) => (prev.includes(id) ? prev : [...prev, id]))
    setActiveId(id)
  }

  const closePanel = (id: string) => {
    setOpenIds((prev) => prev.filter((x) => x !== id))
    setActiveId((prev) => (prev === id ? null : prev))
  }

  const doAction = async (id: string, action: 'pause' | 'resume' | 'run-now') => {
    setBusy(id + action)
    setError(null)
    try {
      if (action === 'pause') await pauseMission(id, '协作台暂停')
      else if (action === 'resume') await resumeMission(id)
      else await runMissionNow(id)
      await loadList()
      await loadDetails([id])
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(null)
    }
  }

  const doReply = async (id: string) => {
    const text = (replies[id] || '').trim()
    if (!text) return
    setBusy(id + 'reply')
    setError(null)
    try {
      await respondMission(id, text)
      setReplies((prev) => ({ ...prev, [id]: '' }))
      await loadList()
      await loadDetails([id])
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(null)
    }
  }

  const grouped = useMemo(() => {
    const q = query.trim().toLowerCase()
    const list = missions.filter(
      (m) =>
        !q ||
        m.title.toLowerCase().includes(q) ||
        m.objective.toLowerCase().includes(q) ||
        expertName(m.expertId).toLowerCase().includes(q)
    )
    const groups: Array<{ key: string; label: string; color: string; items: Mission[] }> = [
      { key: 'needs_user', label: '等你回复', color: '#f97316', items: [] },
      { key: 'active', label: '进行中', color: '#4d6bfe', items: [] },
      { key: 'done', label: '已完成', color: '#22c55e', items: [] },
      { key: 'stopped', label: '已停止 / 受阻', color: '#a1a1aa', items: [] },
    ]
    for (const m of list) {
      if (m.status === 'needs_user') groups[0].items.push(m)
      else if (['active', 'running', 'waiting'].includes(m.status)) groups[1].items.push(m)
      else if (m.status === 'done') groups[2].items.push(m)
      else groups[3].items.push(m)
    }
    return groups
  }, [missions, query, expertName])

  const stats = useMemo(() => {
    const c = (s: MissionStatus[]) => missions.filter((m) => s.includes(m.status)).length
    return {
      total: missions.length,
      running: c(['active', 'running', 'waiting']),
      urgent: c(['needs_user']),
      done: c(['done']),
      stopped: c(['paused', 'blocked', 'failed', 'draft']),
    }
  }, [missions])

  const childrenByParent = useMemo(() => {
    const map: Record<string, Mission[]> = {}
    for (const m of missions) {
      if (m.parentId) (map[m.parentId] ||= []).push(m)
    }
    return map
  }, [missions])

  return (
    <div className="h-full flex flex-col" style={{ display: visible ? 'flex' : 'none' }}>
      <div className="flex-1 flex min-h-0">
        {/* 左侧：Agent 列表 */}
        <aside
          className="w-[248px] shrink-0 flex flex-col border-r"
          style={{ borderColor: 'var(--border)', background: 'var(--bg-secondary)' }}
        >
          <div className="px-3 pt-3 pb-2 space-y-2">
            <div className="flex items-center gap-2">
              <Bot size={15} style={{ color: 'var(--accent)' }} />
              <span className="text-sm font-medium">Agent 协作台</span>
              <span
                className="ml-auto text-[10px] px-1.5 py-0.5 rounded-full"
                style={{ background: 'var(--bg)', color: 'var(--text-tertiary)' }}
              >
                {stats.total}
              </span>
            </div>
            <div
              className="flex items-center gap-1.5 px-2 py-1.5 rounded-lg"
              style={{ background: 'var(--bg)', border: '1px solid var(--border)' }}
            >
              <Search size={13} style={{ color: 'var(--text-tertiary)' }} />
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索 Agent / 目标…"
                className="flex-1 bg-transparent outline-none text-[11px]"
                style={{ color: 'var(--text-primary)' }}
              />
            </div>
          </div>
          <div className="flex-1 overflow-y-auto px-2 pb-3">
            {grouped.map((g) =>
              g.items.length === 0 ? null : (
                <div key={g.key} className="mb-3">
                  <div
                    className="px-1.5 py-1 text-[10px] font-medium flex items-center gap-1.5"
                    style={{ color: g.color }}
                  >
                    <span className="w-1.5 h-1.5 rounded-full" style={{ background: g.color }} />
                    {g.label}
                    <span style={{ color: 'var(--text-tertiary)' }}>{g.items.length}</span>
                  </div>
                  <div className="space-y-0.5">
                    {g.items.map((m) => {
                      const meta = STATUS_META[m.status] || STATUS_META.draft
                      const isOpen = openIds.includes(m.id)
                      const isActive = activeId === m.id
                      return (
                        <button
                          key={m.id}
                          onClick={() => openPanel(m.id)}
                          className="w-full text-left px-2 py-1.5 rounded-lg transition-all hover:opacity-80"
                          style={{
                            background: isActive
                              ? 'var(--accent)'
                              : isOpen
                                ? 'var(--bg)'
                                : 'transparent',
                            color: isActive ? '#fff' : 'var(--text-primary)',
                          }}
                        >
                          <div className="flex items-center gap-1.5">
                            <span
                              className="w-1.5 h-1.5 rounded-full shrink-0"
                              style={{ background: isActive ? '#fff' : meta.color }}
                            />
                            <span className="flex-1 truncate text-[11px] font-medium">
                              {m.title}
                            </span>
                          </div>
                          <div
                            className="flex items-center gap-1.5 mt-0.5 pl-3 text-[10px]"
                            style={{
                              color: isActive ? 'rgba(255,255,255,.75)' : 'var(--text-tertiary)',
                            }}
                          >
                            {m.parentId && (
                              <span
                                className="shrink-0 px-1 rounded"
                                style={{
                                  background: isActive ? 'rgba(255,255,255,.2)' : 'var(--bg)',
                                  color: 'inherit',
                                }}
                              >
                                子
                              </span>
                            )}
                            <span className="truncate">{expertName(m.expertId)}</span>
                            <span>·</span>
                            <span>{meta.label}</span>
                          </div>
                        </button>
                      )
                    })}
                  </div>
                </div>
              )
            )}
            {missions.length === 0 && (
              <div
                className="px-2 py-6 text-center text-[11px] leading-relaxed"
                style={{ color: 'var(--text-tertiary)' }}
              >
                还没有 Agent。
                <br />
                到「专家」页新建一个任务，它就会出现在这里。
              </div>
            )}
          </div>
        </aside>

        {/* 中间：多个 Agent 面板 */}
        <div className="flex-1 flex min-w-0 overflow-x-auto">
          {openIds.length === 0 ? (
            <div className="flex-1 flex items-center justify-center px-6">
              <div className="text-center space-y-3 max-w-md">
                <div
                  className="w-12 h-12 rounded-2xl flex items-center justify-center mx-auto"
                  style={{ background: 'var(--bg-secondary)' }}
                >
                  <Bot size={22} style={{ color: 'var(--accent)' }} />
                </div>
                <div className="text-base font-medium">多 Agent 协作工作台</div>
                <div className="text-xs leading-relaxed" style={{ color: 'var(--text-tertiary)' }}>
                  从左侧选择一个 Agent 打开面板。多个面板可并排，像 Orca
                  一样同屏盯住所有任务——看进度、看活动、卡住时直接回复。
                </div>
              </div>
            </div>
          ) : (
            openIds.map((id) => {
              const m = missions.find((x) => x.id === id)
              if (!m) return null
              const meta = STATUS_META[m.status] || STATUS_META.draft
              const events = details[id] || []
              const lines = events
                .map((e, i) => summarize(e, i))
                .filter(Boolean)
                .reverse()
                .slice(0, 12) as EventLine[]
              const reached = new Set(
                events.filter((e) => e.type === 'milestone' && e.id).map((e) => String(e.id))
              )
              const milestones = m.milestones || []
              const doneMs = milestones.filter((x) => reached.has(x.id)).length
              const needReply = m.status === 'needs_user'
              return (
                <div
                  key={id}
                  className="w-[380px] shrink-0 flex flex-col border-r"
                  style={{
                    borderColor: 'var(--border)',
                    background: activeId === id ? 'var(--bg)' : 'var(--bg-secondary)',
                  }}
                  onClick={() => setActiveId(id)}
                >
                  {/* 面板头 */}
                  <div
                    className="shrink-0 px-3 py-2.5 border-b"
                    style={{ borderColor: 'var(--border)' }}
                  >
                    <div className="flex items-start gap-2">
                      <span
                        className="mt-1 w-2 h-2 rounded-full shrink-0"
                        style={{ background: meta.color }}
                      />
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span className="text-[13px] font-semibold truncate">{m.title}</span>
                          <ArrowUpRight size={12} style={{ color: 'var(--text-tertiary)' }} />
                        </div>
                        <div className="flex items-center gap-1.5 mt-1">
                          <span
                            className="text-[10px] px-1.5 py-0.5 rounded"
                            style={{ background: 'var(--bg)', color: meta.color }}
                          >
                            {meta.label}
                          </span>
                          <span className="text-[10px]" style={{ color: 'var(--text-tertiary)' }}>
                            {expertName(m.expertId)}
                          </span>
                          {m.parentId && (
                            <span
                              className="text-[10px] px-1 rounded"
                              style={{ background: 'var(--bg)', color: 'var(--text-tertiary)' }}
                            >
                              子 Agent
                            </span>
                          )}
                          {(childrenByParent[m.id]?.length || 0) > 0 && (
                            <span className="text-[10px]" style={{ color: 'var(--accent)' }}>
                              {childrenByParent[m.id].length} 子任务
                            </span>
                          )}
                          <span
                            className="text-[10px] ml-auto flex items-center gap-1"
                            style={{ color: 'var(--text-tertiary)' }}
                          >
                            <Timer size={11} /> {elapsed(m)}
                          </span>
                        </div>
                      </div>
                      <button
                        onClick={(e) => {
                          e.stopPropagation()
                          closePanel(id)
                        }}
                        className="p-1 rounded-md hover:opacity-60 shrink-0"
                        style={{ color: 'var(--text-tertiary)' }}
                        title="关闭面板"
                      >
                        <X size={14} />
                      </button>
                    </div>
                    {/* 操作条 */}
                    <div className="flex items-center gap-1.5 mt-2.5">
                      <button
                        onClick={(e) => {
                          e.stopPropagation()
                          void doAction(id, 'run-now')
                        }}
                        disabled={!!busy}
                        className="flex items-center gap-1 px-2 py-1 rounded-md text-[10px] transition-all hover:opacity-70 disabled:opacity-40"
                        style={{ background: 'var(--accent)', color: '#fff' }}
                      >
                        <Play size={11} /> 立即运行
                      </button>
                      <button
                        onClick={(e) => {
                          e.stopPropagation()
                          void doAction(id, m.status === 'paused' ? 'resume' : 'pause')
                        }}
                        disabled={!!busy}
                        className="flex items-center gap-1 px-2 py-1 rounded-md text-[10px] transition-all hover:opacity-70 disabled:opacity-40"
                        style={{
                          background: 'var(--bg)',
                          color: 'var(--text-secondary)',
                          border: '1px solid var(--border)',
                        }}
                      >
                        {m.status === 'paused' ? <RotateCw size={11} /> : <Pause size={11} />}
                        {m.status === 'paused' ? '继续' : '暂停'}
                      </button>
                      <span
                        className="ml-auto text-[10px]"
                        style={{ color: 'var(--text-tertiary)' }}
                      >
                        {m.turnsUsed} 轮
                      </span>
                    </div>
                  </div>

                  {/* 面板内容 */}
                  <div className="flex-1 overflow-y-auto px-3 py-2.5 space-y-2.5">
                    {/* 目标卡 */}
                    <div
                      className="rounded-lg p-2.5"
                      style={{ background: 'var(--bg)', border: '1px solid var(--border)' }}
                    >
                      <div
                        className="flex items-center gap-1.5 text-[10px] font-medium mb-1"
                        style={{ color: 'var(--accent)' }}
                      >
                        <Zap size={11} /> 目标
                      </div>
                      <div
                        className="text-[11px] leading-relaxed line-clamp-3"
                        style={{ color: 'var(--text-secondary)' }}
                      >
                        {m.objective}
                      </div>
                    </div>

                    {/* 里程碑进度 */}
                    {milestones.length > 0 && (
                      <div
                        className="rounded-lg p-2.5"
                        style={{ background: 'var(--bg)', border: '1px solid var(--border)' }}
                      >
                        <div
                          className="flex items-center justify-between text-[10px] mb-1.5"
                          style={{ color: 'var(--text-tertiary)' }}
                        >
                          <span className="flex items-center gap-1">
                            <ListTodo size={11} /> 里程碑
                          </span>
                          <span>
                            {doneMs} / {milestones.length}
                          </span>
                        </div>
                        <div
                          className="h-1.5 rounded-full overflow-hidden"
                          style={{ background: 'var(--border)' }}
                        >
                          <div
                            className="h-full rounded-full transition-all"
                            style={{
                              width: `${Math.round((doneMs / milestones.length) * 100)}%`,
                              background: 'var(--accent)',
                            }}
                          />
                        </div>
                        <div className="flex flex-wrap gap-1 mt-2">
                          {milestones.slice(-6).map((ms) => {
                            const ok = reached.has(ms.id)
                            return (
                              <span
                                key={ms.id}
                                className="text-[9px] px-1.5 py-0.5 rounded"
                                style={{
                                  background: ok ? 'var(--accent)' : 'var(--bg-secondary)',
                                  color: ok ? '#fff' : 'var(--text-tertiary)',
                                }}
                              >
                                {ok ? '★ ' : ''}
                                {ms.label}
                              </span>
                            )
                          })}
                        </div>
                      </div>
                    )}

                    {/* 并行子 Agent（mission_spawn 派生） */}
                    {(childrenByParent[m.id]?.length || 0) > 0 && (
                      <div
                        className="rounded-lg p-2.5"
                        style={{ background: 'var(--bg)', border: '1px solid var(--border)' }}
                      >
                        <div
                          className="flex items-center justify-between text-[10px] mb-1.5"
                          style={{ color: 'var(--text-tertiary)' }}
                        >
                          <span className="flex items-center gap-1">
                            <Bot size={11} /> 子 Agent（并行）
                          </span>
                          <span>
                            {childrenByParent[m.id].filter((c) => c.status === 'done').length} /{' '}
                            {childrenByParent[m.id].length}
                          </span>
                        </div>
                        <div className="space-y-1">
                          {childrenByParent[m.id].map((c) => {
                            const cm = STATUS_META[c.status] || STATUS_META.draft
                            return (
                              <button
                                key={c.id}
                                onClick={(e) => {
                                  e.stopPropagation()
                                  openPanel(c.id)
                                }}
                                className="w-full flex items-center gap-1.5 px-1.5 py-1 rounded text-[10px] text-left hover:opacity-70"
                                style={{ background: 'var(--bg-secondary)' }}
                              >
                                <span
                                  className="w-1.5 h-1.5 rounded-full shrink-0"
                                  style={{ background: cm.color }}
                                />
                                <span
                                  className="flex-1 truncate"
                                  style={{ color: 'var(--text-secondary)' }}
                                >
                                  {c.title}
                                </span>
                                <span className="shrink-0" style={{ color: cm.color }}>
                                  {cm.label}
                                </span>
                              </button>
                            )
                          })}
                        </div>
                      </div>
                    )}

                    {/* 最近回复 */}
                    {m.lastReply && (
                      <div
                        className="rounded-lg p-2.5"
                        style={{ background: 'var(--bg)', border: '1px solid var(--border)' }}
                      >
                        <div
                          className="flex items-center gap-1.5 text-[10px] font-medium mb-1"
                          style={{ color: 'var(--text-tertiary)' }}
                        >
                          <MessageSquare size={11} /> 最近回复 · {fmtTime(m.lastRunAt)}
                        </div>
                        <div
                          className="text-[11px] leading-relaxed whitespace-pre-wrap break-words"
                          style={{ color: 'var(--text-secondary)' }}
                        >
                          {m.lastReply.slice(0, 400)}
                        </div>
                      </div>
                    )}

                    {/* 活动 */}
                    <div>
                      <div
                        className="flex items-center gap-1.5 text-[10px] font-medium mb-1.5"
                        style={{ color: 'var(--text-tertiary)' }}
                      >
                        <Activity size={11} /> 活动
                      </div>
                      {lines.length === 0 ? (
                        <div className="text-[10px] py-2" style={{ color: 'var(--text-tertiary)' }}>
                          暂无活动记录
                        </div>
                      ) : (
                        <div className="space-y-1.5">
                          {lines.map((ln) => (
                            <div key={ln.key} className="flex items-start gap-2 text-[10px]">
                              <span
                                className="shrink-0 font-mono w-3 text-center"
                                style={{ color: ln.color }}
                              >
                                {ln.icon}
                              </span>
                              <span
                                className="flex-1 break-words leading-relaxed"
                                style={{ color: 'var(--text-secondary)' }}
                              >
                                {ln.text}
                              </span>
                              <span
                                className="shrink-0 font-mono"
                                style={{ color: 'var(--text-tertiary)' }}
                              >
                                {ln.at ? fmtTime(ln.at) : ''}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>

                  {/* 底部输入框 */}
                  <div className="shrink-0 p-2.5 border-t" style={{ borderColor: 'var(--border)' }}>
                    {error && (
                      <div
                        className="text-[10px] mb-1.5 flex items-center gap-1"
                        style={{ color: 'var(--danger)' }}
                      >
                        <AlertCircle size={11} /> {error}
                      </div>
                    )}
                    <div
                      className="rounded-xl p-2"
                      style={{ background: 'var(--bg)', border: '1px solid var(--border)' }}
                    >
                      <textarea
                        value={replies[id] || ''}
                        onChange={(e) => setReplies((prev) => ({ ...prev, [id]: e.target.value }))}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && !e.shiftKey) {
                            e.preventDefault()
                            void doReply(id)
                          }
                        }}
                        placeholder={needReply ? '你的回复会解锁这个 Agent…' : '给这个 Agent 留言…'}
                        rows={2}
                        className="w-full bg-transparent outline-none resize-none text-[11px] leading-relaxed"
                        style={{ color: 'var(--text-primary)' }}
                      />
                      <div className="flex items-center justify-between mt-1">
                        <span className="text-[9px]" style={{ color: 'var(--text-tertiary)' }}>
                          {needReply ? '等待你拍板 · Enter 发送' : 'Enter 发送 · Shift+Enter 换行'}
                        </span>
                        <button
                          onClick={(e) => {
                            e.stopPropagation()
                            void doReply(id)
                          }}
                          disabled={!replies[id]?.trim() || !!busy}
                          className="w-6 h-6 rounded-lg flex items-center justify-center transition-all disabled:opacity-30"
                          style={{ background: 'var(--accent)', color: '#fff' }}
                          title="回复"
                        >
                          <Send size={12} />
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              )
            })
          )}
        </div>
      </div>

      {/* 底部状态栏 */}
      <div
        className="shrink-0 h-7 px-3 flex items-center gap-4 text-[10px] border-t"
        style={{
          borderColor: 'var(--border)',
          background: 'var(--bg-secondary)',
          color: 'var(--text-tertiary)',
        }}
      >
        <span className="flex items-center gap-1">
          <Bot size={11} /> Agent {stats.total}
        </span>
        <span className="flex items-center gap-1">
          <CheckCircle2 size={11} style={{ color: '#4d6bfe' }} /> 运行中 {stats.running}
        </span>
        <span
          className="flex items-center gap-1"
          style={{ color: stats.urgent ? '#f97316' : undefined }}
        >
          <AlertCircle size={11} /> 等你回复 {stats.urgent}
        </span>
        <span style={{ color: '#22c55e' }}>已完成 {stats.done}</span>
        <span>已停止 {stats.stopped}</span>
        <span className="ml-auto flex items-center gap-1">
          <ChevronRight size={11} /> 每 4 秒自动刷新
        </span>
      </div>
    </div>
  )
}
