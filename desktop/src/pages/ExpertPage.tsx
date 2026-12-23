import { useCallback, useEffect, useMemo, useState, type CSSProperties } from 'react'
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Send,
  Sparkles,
  Trash2,
  XCircle,
} from 'lucide-react'
import { getActiveModel, type AppConfig } from '../store'
import {
  activateMission,
  createMission,
  deleteMission,
  draftMissionContract,
  fetchExperts,
  fetchMission,
  fetchMissionInbox,
  fetchMissions,
  pauseMission,
  respondMission,
  resumeMission,
  runMissionNow,
  type ExpertInfo,
  type Mission,
  type MissionAcceptance,
  type MissionEvent,
  type MissionInboxItem,
  type MissionLLMRequest,
  type MissionSchedule,
  type MissionStatus,
} from '../api'
import { useResizablePanel } from '../hooks/useResizablePanel'
import { LEFT_PANEL_DEFAULT_WIDTH, LEFT_PANEL_MIN_WIDTH } from '../constants'
import ResizeHandle from '../components/ResizeHandle'
import TaskExpertPicker from '../components/TaskExpertPicker'
import MissionExpertsCard from '../components/MissionExpertsCard'

interface Props {
  config: AppConfig
  visible: boolean
}

interface AutoStartState {
  ok: boolean
  enabled: boolean
  supported: boolean
  detail?: string
  error?: string
}

interface ServiceStatus {
  running: boolean
  pid?: number
  mode?: string
  port?: number
  startedAt?: string
}

const STATUS_META: Record<MissionStatus, { label: string; color: string }> = {
  draft: { label: '草稿', color: '#71717a' },
  active: { label: '运行中', color: '#4d6bfe' },
  running: { label: '正在执行', color: '#f59e0b' },
  waiting: { label: '等待', color: '#0ea5e9' },
  needs_user: { label: '等你回复', color: '#f97316' },
  paused: { label: '已暂停', color: '#a1a1aa' },
  done: { label: '已完成', color: '#22c55e' },
  blocked: { label: '受阻', color: '#ef4444' },
  failed: { label: '失败', color: '#ef4444' },
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

function fmtTime(iso?: string): string {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

function fmtDur(ms: number): string {
  if (ms < 60_000) return `${Math.round(ms / 1000)} 秒`
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)} 分钟`
  if (ms < 86_400_000) return `${+(ms / 3_600_000).toFixed(1)} 小时`
  return `${+(ms / 86_400_000).toFixed(1)} 天`
}

function scheduleText(s: MissionSchedule): string {
  switch (s.kind) {
    case 'once':
      return s.at ? `单次 · ${fmtTime(s.at)}` : '持续做到验收通过'
    case 'self-paced':
      return `自定步调（${fmtDur(s.minIntervalMs ?? 60_000)}–${fmtDur(s.maxIntervalMs ?? 900_000)}）`
    case 'interval':
      return `每 ${fmtDur(s.everyMs ?? 3_600_000)}`
    case 'cron':
      return `定时 ${s.cron || '0 9 * * *'}`
    default:
      return String((s as { kind?: string }).kind || '')
  }
}

interface EventView {
  label: string
  text: string
  tone: 'ok' | 'fail' | 'warn' | 'info'
}

function summarizeEvent(e: MissionEvent): EventView {
  const s = (k: string): string => (e[k] === undefined || e[k] === null ? '' : String(e[k]))
  switch (e.type) {
    case 'spawn':
      return {
        label: '子任务',
        text: `派生 ${s('title') || s('childId')}${
          s('mode') === 'worktree'
            ? ` · worktree${s('branch') ? ` ${s('branch')}` : ''}`
            : s('mode') === 'copy'
              ? ' · 独立副本'
              : s('workspace')
                ? ` · ${s('workspace')}`
                : ''
        }${s('warning') ? ` ⚠ ${s('warning')}` : ''}`,
        tone: 'info',
      }
    case 'report':
      return {
        label: '回执',
        text: `${s('outcome') === 'failed' ? '失败' : '成功'} · ${s('summary').slice(0, 160)}${
          Array.isArray(e.files) && e.files.length ? ` · 文件 ${e.files.length} 个` : ''
        }`,
        tone: s('outcome') === 'failed' ? 'fail' : 'ok',
      }
    case 'ask':
      return {
        label: '提问',
        text:
          s('action') === 'answered'
            ? `已${s('denied') === 'true' ? '拒绝' : '回答'}：${s('answer').slice(0, 140)}`
            : `${s('title') ? `${s('title')} · ` : ''}${s('question').slice(0, 160)}`,
        tone: s('action') === 'answered' ? 'ok' : 'warn',
      }
    case 'decision':
      return {
        label: '决策门',
        text:
          s('action') === 'resolved'
            ? `已裁决：${s('resolution').slice(0, 140)}`
            : `待裁决：${s('question').slice(0, 160)}`,
        tone: s('action') === 'resolved' ? 'ok' : 'warn',
      }
    case 'memory':
      return {
        label: '记忆',
        text:
          s('action') === 'upkeep'
            ? `整理记忆（${s('changed') === 'true' ? '已归并' : '无变化'}）`
            : s('action') === 'undo'
              ? '撤销上一次整理'
              : `写入 ${s('key')}（${s('chars')} 字符）`,
        tone: 'info',
      }
    case 'suggestion':
      return {
        label: '巡检',
        text:
          s('action') === 'adopted'
            ? `采纳建议：${s('text').slice(0, 140)}`
            : s('action') === 'dismissed'
              ? '忽略一条建议'
              : `生成 ${s('count')} 条建议`,
        tone: s('action') === 'adopted' ? 'ok' : 'info',
      }
    case 'workspace':
      return {
        label: '工作区',
        text:
          s('action') === 'removed'
            ? `已清理（${s('mode')}）`
            : `清理失败（保留可重试）：${s('error').slice(0, 120)}`,
        tone: s('action') === 'removed' ? 'ok' : 'fail',
      }
    case 'trigger':
      return {
        label: '事件',
        text: `${s('event') || s('action')}${s('source') ? `（${s('source')}）` : ''}`,
        tone: 'info',
      }
    case 'milestone': {
      const stage = s('stage')
      const value = Number(e.value ?? 0)
      const unit = s('unit')
      const val = Number.isFinite(value) && value > 0 ? ` · ${value.toLocaleString()}${unit}` : ''
      return {
        label: stage ? `★ ${stage}` : '★ 里程碑',
        text: `${s('label')}${val}`,
        tone: 'ok',
      }
    }
    case 'status': {
      const st = s('status')
      return {
        label: '状态',
        text: `${STATUS_META[st as MissionStatus]?.label || st}${s('reason') ? ` · ${s('reason')}` : ''}`,
        tone:
          st === 'done'
            ? 'ok'
            : st === 'paused' || st === 'blocked' || st === 'needs_user'
              ? 'warn'
              : 'info',
      }
    }
    case 'turn_start':
      return { label: '轮次', text: `第 ${s('turn')} 轮开始`, tone: 'info' }
    case 'turn_end':
      return {
        label: '轮次',
        text: `第 ${s('turn')} 轮结束（${s('stop') || 'stop'}，${s('tools')} 次工具调用）`,
        tone: 'info',
      }
    case 'tool':
      return {
        label: '工具',
        text: `${s('name')} ${e.ok === false ? '失败' : '成功'}${s('result') ? ` · ${s('result').slice(0, 160)}` : ''}`,
        tone: e.ok === false ? 'fail' : 'ok',
      }
    case 'gate':
      return {
        label: '验收',
        text: `${s('gateId')} ${e.ok === true ? '通过' : `失败（退出码 ${e.exitCode ?? 'null'}）`}${
          s('frozenViolation') ? ` · ${s('frozenViolation')}` : ''
        }`,
        tone: e.ok === true ? 'ok' : 'fail',
      }
    case 'verdict':
      return {
        label: '判定',
        text: `${s('verdict')} · ${s('reason')}`,
        tone: e.verdict === 'done' ? 'ok' : e.verdict === 'continue' ? 'info' : 'warn',
      }
    case 'escalation':
      return {
        label: '请求',
        text: e.action === 'resolved' ? `已回复：${s('answer')}` : `${s('question')}`,
        tone: e.action === 'resolved' ? 'ok' : 'warn',
      }
    case 'artifact':
      return { label: '交付物', text: s('path'), tone: 'ok' }
    case 'permission':
      return {
        label: '权限',
        text: `${s('tool')} → ${s('decision') === 'allow' ? '允许' : '拒绝'}${s('reason') ? `（${s('reason')}）` : ''}`,
        tone: e.decision === 'allow' ? 'ok' : 'warn',
      }
    case 'error':
      return { label: '错误', text: s('message'), tone: 'fail' }
    case 'notify':
      return { label: '通知', text: `${s('kind')} · ${s('summary')}`, tone: 'info' }
    default:
      return { label: e.type, text: JSON.stringify(e).slice(0, 200), tone: 'info' }
  }
}

function toneColor(tone: EventView['tone']): string {
  return tone === 'ok'
    ? '#22c55e'
    : tone === 'fail'
      ? '#ef4444'
      : tone === 'warn'
        ? '#f97316'
        : 'var(--text-tertiary)'
}

const INPUT_STYLE: CSSProperties = {
  border: '1px solid var(--border)',
  background: 'var(--bg)',
  color: 'var(--text)',
}
const INPUT_CLS = 'w-full px-3 py-2 rounded-lg text-sm outline-none focus:border-[var(--accent)]'

interface DraftForm {
  objective: string
  title: string
  expertId: string
  expertIds: string[]
  workspace: string
  tier: 'readonly' | 'workspace' | 'full'
  scheduleKind: 'once' | 'self-paced' | 'interval' | 'cron'
  everyMinutes: string
  cron: string
  maxTurns: string
  outcome: string
  verification: string
  constraints: string
  boundaries: string
  stopWhen: string
  gatesText: string
  judge: boolean
}

function initialForm(workspace: string): DraftForm {
  return {
    objective: '',
    title: '',
    expertId: '',
    expertIds: [],
    workspace: workspace || '',
    tier: 'workspace',
    scheduleKind: 'once',
    everyMinutes: '60',
    cron: '0 9 * * *',
    maxTurns: '100',
    outcome: '',
    verification: '',
    constraints: '',
    boundaries: '',
    stopWhen: '',
    gatesText: '',
    judge: true,
  }
}

export default function ExpertPage({ config, visible }: Props) {
  const { width: leftWidth, onResizeStart: onLeftResizeStart } = useResizablePanel({
    initialWidth: LEFT_PANEL_DEFAULT_WIDTH,
    minWidth: LEFT_PANEL_MIN_WIDTH,
    side: 'left',
  })
  const [missions, setMissions] = useState<Mission[]>([])
  const [inbox, setInbox] = useState<MissionInboxItem[]>([])
  const [experts, setExperts] = useState<ExpertInfo[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [detail, setDetail] = useState<{ mission: Mission; events: MissionEvent[] } | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [answer, setAnswer] = useState('')
  const [wizardOpen, setWizardOpen] = useState(false)
  const [form, setForm] = useState<DraftForm>(() => initialForm(config.workspace || ''))
  const [drafting, setDrafting] = useState(false)
  const [draftHint, setDraftHint] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [serviceStatus, setServiceStatus] = useState<ServiceStatus | null>(null)
  const [autoStart, setAutoStart] = useState<AutoStartState | null>(null)
  const [autoBusy, setAutoBusy] = useState(false)
  const [autoError, setAutoError] = useState<string | null>(null)

  const loadList = useCallback(async () => {
    try {
      const [ms, ib] = await Promise.all([fetchMissions(), fetchMissionInbox()])
      setMissions(ms)
      setInbox(ib)
    } catch (e) {
      setError(errMsg(e))
    }
  }, [])

  const loadDetail = useCallback(async (id: string) => {
    try {
      const d = await fetchMission(id)
      setDetail((prev) => {
        if (
          prev &&
          prev.mission.id === d.mission.id &&
          prev.mission.updatedAt === d.mission.updatedAt &&
          prev.events.length === d.events.length
        ) {
          return prev
        }
        return d
      })
    } catch (_e) {
      /* 任务可能刚被删除，下次刷新列表会同步 */
    }
  }, [])

  const loadService = useCallback(async () => {
    const api = window.electronAPI
    if (!api?.autoStart && !api?.service) return
    try {
      if (api.service) setServiceStatus(await api.service.status())
      if (api.autoStart) setAutoStart(await api.autoStart.get())
    } catch (_e) {
      /* 后台服务状态读取失败不影响任务列表 */
    }
  }, [])

  const toggleAutoStart = async (next: boolean) => {
    const api = window.electronAPI?.autoStart
    if (!api) return
    setAutoBusy(true)
    setAutoError(null)
    try {
      const r = await api.set(next)
      setAutoStart(r)
      if (!r.ok) setAutoError(r.error || '设置失败')
    } catch (e) {
      setAutoError(errMsg(e))
    } finally {
      setAutoBusy(false)
    }
  }

  useEffect(() => {
    if (!visible) return
    void loadList()
    void loadService()
    fetchExperts()
      .then(setExperts)
      .catch(() => {})
    const timer = setInterval(() => {
      void loadList()
      void loadService()
      if (selectedId) void loadDetail(selectedId)
    }, 4000)
    return () => clearInterval(timer)
  }, [visible, loadList, loadDetail, loadService, selectedId])

  useEffect(() => {
    if (!visible || !selectedId) return
    void loadDetail(selectedId)
    setAnswer('')
  }, [visible, selectedId, loadDetail])

  const refreshAll = useCallback(async () => {
    await loadList()
    if (selectedId) await loadDetail(selectedId)
  }, [loadList, loadDetail, selectedId])

  const runAction = async (label: string, fn: () => Promise<unknown>) => {
    setBusy(label)
    setError(null)
    try {
      await fn()
      await refreshAll()
    } catch (e) {
      setError(errMsg(e))
    } finally {
      setBusy(null)
    }
  }

  const handleRespond = async (id: string) => {
    const text = answer.trim()
    if (!text) return
    await runAction('正在提交回复…', async () => {
      await respondMission(id, text)
      setAnswer('')
    })
  }

  const handleDelete = async (m: Mission) => {
    if (!window.confirm(`确定删除任务「${m.title}」？事件记录也会一并删除。`)) return
    await runAction('正在删除…', async () => {
      await deleteMission(m.id)
      if (selectedId === m.id) {
        setSelectedId(null)
        setDetail(null)
      }
    })
  }

  const openWizard = () => {
    setForm(initialForm(config.workspace || ''))
    setDraftHint('')
    setFormError(null)
    setWizardOpen(true)
  }

  const activeLlm = (): MissionLLMRequest | undefined => {
    const m = getActiveModel(config)
    if (!m) return undefined
    return { provider: m.provider, base_url: m.baseUrl, api_key: m.apiKey, model: m.model }
  }

  const handleDraftContract = async () => {
    const objective = form.objective.trim()
    if (!objective) {
      setFormError('先写一句目标，再让 AI 补全验收标准')
      return
    }
    setDrafting(true)
    setFormError(null)
    try {
      const r = await draftMissionContract(objective, {
        workspace: form.workspace.trim() || undefined,
        llm: activeLlm(),
      })
      const c: MissionAcceptance = r.contract
      setForm((f) => ({
        ...f,
        outcome: c.outcome || f.outcome,
        verification: c.verification || '',
        constraints: c.constraints || '',
        boundaries: c.boundaries || '',
        stopWhen: c.stopWhen || '',
        gatesText: (c.gates || []).map((g) => g.command).join('\n'),
        judge: c.judge !== false,
      }))
      setDraftHint(
        r.drafted ? '已根据目标生成验收标准，可直接修改' : '未调用到模型，已填入默认验收标准'
      )
    } catch (e) {
      setFormError(errMsg(e))
    } finally {
      setDrafting(false)
    }
  }

  const handleCreate = async (startNow: boolean) => {
    const objective = form.objective.trim()
    if (!objective) {
      setFormError('目标必填：一句话说清要达成什么')
      return
    }
    setSubmitting(true)
    setFormError(null)
    try {
      const gates = form.gatesText
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
      const schedule: MissionSchedule =
        form.scheduleKind === 'interval'
          ? {
              kind: 'interval',
              everyMs: Math.max(1000, Math.round((Number(form.everyMinutes) || 60) * 60_000)),
            }
          : form.scheduleKind === 'cron'
            ? { kind: 'cron', cron: form.cron.trim() || '0 9 * * *' }
            : form.scheduleKind === 'self-paced'
              ? { kind: 'self-paced' }
              : { kind: 'once' }
      const created = await createMission({
        objective,
        title: form.title.trim() || undefined,
        expert_id: form.expertId || undefined,
        expert_ids: form.expertIds.length ? form.expertIds : undefined,
        workspace: form.workspace.trim() || undefined,
        permission_tier: form.tier,
        schedule,
        budget: { maxTurns: Math.max(1, Number(form.maxTurns) || 100) },
        acceptance: {
          outcome: form.outcome.trim() || objective,
          verification: form.verification.trim(),
          constraints: form.constraints.trim() || undefined,
          boundaries: form.boundaries.trim() || undefined,
          stopWhen: form.stopWhen.trim() || undefined,
          gates,
          judge: form.judge,
        },
        llm: activeLlm(),
      })
      setWizardOpen(false)
      setSelectedId(created.id)
      await loadList()
      await loadDetail(created.id)
      if (startNow) {
        setBusy('正在运行第一轮…')
        try {
          await runMissionNow(created.id)
        } finally {
          setBusy(null)
        }
        await refreshAll()
      }
    } catch (e) {
      setFormError(errMsg(e))
    } finally {
      setSubmitting(false)
    }
  }

  const selectedMission =
    detail?.mission.id === selectedId ? detail.mission : missions.find((m) => m.id === selectedId)
  const events = useMemo(
    () => (detail?.mission.id === selectedId ? detail.events : []),
    [detail, selectedId]
  )
  const timeline = useMemo(() => [...events].reverse(), [events])

  const setF = <K extends keyof DraftForm>(key: K, value: DraftForm[K]) =>
    setForm((f) => ({ ...f, [key]: value }))

  return (
    <div
      className="flex-1 flex overflow-hidden min-h-0"
      style={{ display: visible ? 'flex' : 'none' }}
    >
      {/* 左栏：任务列表 + 待回复收件箱 */}
      <aside
        className="shrink-0 border-r relative flex flex-col overflow-hidden"
        style={{ width: leftWidth, borderColor: 'var(--border)', background: 'var(--bg-secondary)' }}
      >
        <ResizeHandle onMouseDown={onLeftResizeStart} />
        <div
          className="flex items-center gap-2 px-3 py-2.5 border-b shrink-0"
          style={{ borderColor: 'var(--border)' }}
        >
          <span className="text-sm font-medium flex-1">任务</span>
          <button
            onClick={() => void loadList()}
            className="p-1.5 rounded-lg hover:opacity-70"
            style={{ color: 'var(--text-tertiary)' }}
            title="刷新"
          >
            <RefreshCw size={14} />
          </button>
          <button
            onClick={openWizard}
            className="flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs text-white"
            style={{ background: 'var(--accent)' }}
          >
            <Plus size={13} /> 新建
          </button>
        </div>
        <div className="flex-1 overflow-y-auto">
          {inbox.length > 0 && (
            <div className="px-3 pt-3 pb-1">
              <div className="text-[11px] font-medium mb-1.5" style={{ color: '#f97316' }}>
                待你回复（{inbox.length}）
              </div>
              <div className="space-y-1.5">
                {inbox.map((it) => (
                  <button
                    key={it.mission_id}
                    onClick={() => setSelectedId(it.mission_id)}
                    className="w-full text-left px-2.5 py-2 rounded-lg text-xs"
                    style={{
                      background: selectedId === it.mission_id ? 'var(--bg-tertiary)' : 'var(--bg)',
                      border: '1px solid var(--border)',
                    }}
                  >
                    <div
                      className="font-medium"
                      style={{
                        display: '-webkit-box',
                        WebkitLineClamp: 2,
                        WebkitBoxOrient: 'vertical',
                        overflow: 'hidden',
                      }}
                    >
                      {it.objective || it.title}
                    </div>
                    <div className="truncate mt-0.5" style={{ color: 'var(--text-tertiary)' }}>
                      {it.escalation.question}
                    </div>
                  </button>
                ))}
              </div>
              <div className="h-px my-3" style={{ background: 'var(--border)' }} />
            </div>
          )}
          {missions.length === 0 ? (
            <div
              className="px-4 py-10 text-center text-xs leading-relaxed"
              style={{ color: 'var(--text-tertiary)' }}
            >
              还没有任务。
              <br />
              给专家一个目标 + 验收结果，
              <br />
              它会自己多轮推进直到达成。
            </div>
          ) : (
            <div className="p-2 space-y-1">
              {missions.map((m) => {
                const meta = STATUS_META[m.status] || STATUS_META.draft
                return (
                  <button
                    key={m.id}
                    onClick={() => setSelectedId(m.id)}
                    className="w-full text-left px-3 py-2.5 rounded-xl transition-all"
                    style={{
                      background: selectedId === m.id ? 'var(--bg)' : 'transparent',
                      border: `1px solid ${selectedId === m.id ? 'var(--border)' : 'transparent'}`,
                    }}
                  >
                    <div className="flex items-center gap-2">
                      <span
                        className="w-1.5 h-1.5 rounded-full shrink-0"
                        style={{ background: meta.color }}
                      />
                      <span className="text-[11px] shrink-0" style={{ color: meta.color }}>
                        {meta.label}
                      </span>
                      <span
                        className="text-[10px] shrink-0 ml-auto"
                        style={{ color: 'var(--text-tertiary)' }}
                      >
                        {scheduleText(m.schedule)}
                      </span>
                    </div>
                    {/* 目标优先展示：列表里直接看到要达成什么 */}
                    <div
                      className="text-xs mt-1.5 leading-relaxed"
                      style={{
                        color: 'var(--text)',
                        display: '-webkit-box',
                        WebkitLineClamp: 3,
                        WebkitBoxOrient: 'vertical',
                        overflow: 'hidden',
                      }}
                      title={m.objective}
                    >
                      {m.objective}
                    </div>
                    {m.title && m.title !== m.objective && (
                      <div
                        className="text-[10px] mt-1 truncate"
                        style={{ color: 'var(--text-tertiary)' }}
                      >
                        {m.title}
                      </div>
                    )}
                    <div
                      className="text-[10px] mt-1 truncate"
                      style={{ color: 'var(--text-tertiary)' }}
                    >
                      已跑 {m.turnsUsed}/{m.budget.maxTurns} 轮
                      {m.nextRunAt && m.status === 'active'
                        ? ` · 下次 ${fmtTime(m.nextRunAt)}`
                        : ''}
                    </div>
                  </button>
                )
              })}
            </div>
          )}
        </div>
        {window.electronAPI?.autoStart && (
          <div
            className="shrink-0 border-t px-3 py-2.5 space-y-1.5"
            style={{ borderColor: 'var(--border)' }}
          >
            <div className="flex items-center gap-2 text-[11px]">
              <span
                className="w-1.5 h-1.5 rounded-full shrink-0"
                style={{ background: serviceStatus?.running ? '#22c55e' : '#a1a1aa' }}
              />
              <span style={{ color: 'var(--text-secondary)' }}>
                后台服务{serviceStatus?.running ? '运行中' : '未运行'}
              </span>
              {serviceStatus?.running && serviceStatus.pid ? (
                <span style={{ color: 'var(--text-tertiary)' }}>pid {serviceStatus.pid}</span>
              ) : null}
            </div>
            <label className="flex items-start gap-2 text-[11px] cursor-pointer select-none">
              <input
                type="checkbox"
                className="mt-0.5"
                checked={!!autoStart?.enabled}
                disabled={autoBusy}
                onChange={(e) => void toggleAutoStart(e.target.checked)}
              />
              <span style={{ color: 'var(--text-secondary)' }}>
                开机自启后台服务（关闭桌面端后任务继续自动运行）
              </span>
            </label>
            {autoError && (
              <div className="text-[10px] break-all" style={{ color: 'var(--danger)' }}>
                {autoError}
              </div>
            )}
          </div>
        )}
      </aside>

      {/* 右栏：任务详情 */}
      <main className="flex-1 overflow-y-auto min-w-0">
        {error && (
          <div
            className="mx-4 mt-3 px-3 py-2 rounded-lg text-xs flex items-center gap-2"
            style={{ background: 'rgba(239,68,68,0.1)', color: 'var(--danger)' }}
          >
            <AlertCircle size={14} /> {error}
          </div>
        )}
        {busy && (
          <div
            className="mx-4 mt-3 px-3 py-2 rounded-lg text-xs flex items-center gap-2"
            style={{ background: 'var(--bg-secondary)', color: 'var(--text-secondary)' }}
          >
            <span
              className="w-1.5 h-1.5 rounded-full animate-pulse"
              style={{ background: 'var(--accent)' }}
            />
            {busy}
          </div>
        )}
        {!selectedId || !selectedMission ? (
          <div className="h-full flex items-center justify-center px-6">
            <div className="text-center space-y-3 max-w-md">
              <div className="text-base font-medium">给一个目标，让专家自己把它做完</div>
              <div className="text-xs leading-relaxed" style={{ color: 'var(--text-tertiary)' }}>
                你只需要写清「要达成什么」和「怎么算达成」。
                任务会按计划自动多轮推进，用验收命令检查结果，
                缺资料自己找，只有确实需要你本人（密钥、付费、拍板）时才会来问。
              </div>
              <button
                onClick={openWizard}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-sm text-white"
                style={{ background: 'var(--accent)' }}
              >
                <Plus size={15} /> 新建任务
              </button>
            </div>
          </div>
        ) : (
          <MissionDetail
            mission={selectedMission}
            timeline={timeline}
            answer={answer}
            setAnswer={setAnswer}
            busy={busy}
            experts={experts}
            llm={activeLlm()}
            onExpertsChanged={() => void refreshAll()}
            onAction={runAction}
            onRespond={handleRespond}
            onDelete={handleDelete}
          />
        )}
      </main>

      {/* 新建任务向导 */}
      {wizardOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{ background: 'rgba(0,0,0,0.45)' }}
          onClick={() => !submitting && setWizardOpen(false)}
        >
          <div
            className="w-full max-w-2xl max-h-[90vh] overflow-y-auto rounded-2xl p-5 shadow-2xl"
            style={{ background: 'var(--bg)', border: '1px solid var(--border)' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between mb-4">
              <div className="text-base font-medium">新建专家任务</div>
              <button
                onClick={() => !submitting && setWizardOpen(false)}
                className="p-1 rounded-lg hover:opacity-70"
                style={{ color: 'var(--text-tertiary)' }}
              >
                ✕
              </button>
            </div>

            <div className="space-y-4">
              <div>
                <label className="block text-xs mb-1.5" style={{ color: 'var(--text-secondary)' }}>
                  目标（一句话说清要达成什么）*
                </label>
                <textarea
                  value={form.objective}
                  onChange={(e) => setF('objective', e.target.value)}
                  rows={2}
                  placeholder="例：调研 2026 年国内桌面 AI 助手竞品，产出对比报告 output/report.md"
                  className={INPUT_CLS}
                  style={INPUT_STYLE}
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label
                    className="block text-xs mb-1.5"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    标题（可选）
                  </label>
                  <input
                    value={form.title}
                    onChange={(e) => setF('title', e.target.value)}
                    placeholder="缺省取目标前 40 字"
                    className={INPUT_CLS}
                    style={INPUT_STYLE}
                  />
                </div>
                <div>
                  <label
                    className="block text-xs mb-1.5"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    协作专家
                  </label>
                  <TaskExpertPicker
                    experts={experts}
                    value={form.expertIds}
                    onChange={(ids) => setF('expertIds', ids)}
                    llm={activeLlm()}
                    onForged={(ex) => {
                      setExperts((prev) => (prev.some((e) => e.id === ex.id) ? prev : [ex, ...prev]))
                    }}
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs mb-1.5" style={{ color: 'var(--text-secondary)' }}>
                  工作区目录
                </label>
                <input
                  value={form.workspace}
                  onChange={(e) => setF('workspace', e.target.value)}
                  placeholder="留空则仅用非文件类工具"
                  className={INPUT_CLS}
                  style={INPUT_STYLE}
                />
              </div>

              {/* 验收合同 */}
              <div
                className="rounded-xl p-3 space-y-3"
                style={{ background: 'var(--bg-secondary)' }}
              >
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium">验收标准（怎么算达成）</span>
                  <button
                    onClick={() => void handleDraftContract()}
                    disabled={drafting}
                    className="flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs"
                    style={{
                      background: 'var(--accent)',
                      color: '#fff',
                      opacity: drafting ? 0.6 : 1,
                    }}
                  >
                    <Sparkles size={12} /> {drafting ? '生成中…' : 'AI 补全验收标准'}
                  </button>
                </div>
                {draftHint && (
                  <div className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                    {draftHint}
                  </div>
                )}
                <div>
                  <label
                    className="block text-[11px] mb-1"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    唯一必须为真的终态（outcome）
                  </label>
                  <input
                    value={form.outcome}
                    onChange={(e) => setF('outcome', e.target.value)}
                    placeholder="缺省与目标相同"
                    className={INPUT_CLS}
                    style={INPUT_STYLE}
                  />
                </div>
                <div>
                  <label
                    className="block text-[11px] mb-1"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    怎么证明（verification）
                  </label>
                  <textarea
                    value={form.verification}
                    onChange={(e) => setF('verification', e.target.value)}
                    rows={2}
                    placeholder="例：output/report.md 存在且包含 5 家竞品的定价与功能对比"
                    className={INPUT_CLS}
                    style={INPUT_STYLE}
                  />
                </div>
                <div>
                  <label
                    className="block text-[11px] mb-1"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    验收命令（每行一条，退出码 0 通过；先于 AI 判定执行）
                  </label>
                  <textarea
                    value={form.gatesText}
                    onChange={(e) => setF('gatesText', e.target.value)}
                    rows={2}
                    placeholder="例：node scripts/check-report.mjs"
                    className={`${INPUT_CLS} font-mono`}
                    style={INPUT_STYLE}
                  />
                </div>
                <div className="grid grid-cols-3 gap-3">
                  <div>
                    <label
                      className="block text-[11px] mb-1"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      不能破坏（constraints）
                    </label>
                    <input
                      value={form.constraints}
                      onChange={(e) => setF('constraints', e.target.value)}
                      className={INPUT_CLS}
                      style={INPUT_STYLE}
                    />
                  </div>
                  <div>
                    <label
                      className="block text-[11px] mb-1"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      范围（boundaries）
                    </label>
                    <input
                      value={form.boundaries}
                      onChange={(e) => setF('boundaries', e.target.value)}
                      placeholder="例：output/"
                      className={INPUT_CLS}
                      style={INPUT_STYLE}
                    />
                  </div>
                  <div>
                    <label
                      className="block text-[11px] mb-1"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      何时停下来问人
                    </label>
                    <input
                      value={form.stopWhen}
                      onChange={(e) => setF('stopWhen', e.target.value)}
                      placeholder="例：需要付费账号"
                      className={INPUT_CLS}
                      style={INPUT_STYLE}
                    />
                  </div>
                </div>
                <label className="flex items-center gap-2 text-xs cursor-pointer">
                  <input
                    type="checkbox"
                    checked={form.judge}
                    onChange={(e) => setF('judge', e.target.checked)}
                  />
                  启用 AI 判定（验收命令通过后再由判定器确认目标真的达成）
                </label>
              </div>

              {/* 计划与预算 */}
              <div className="grid grid-cols-3 gap-3">
                <div>
                  <label
                    className="block text-xs mb-1.5"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    推进方式
                  </label>
                  <select
                    value={form.scheduleKind}
                    onChange={(e) =>
                      setF('scheduleKind', e.target.value as DraftForm['scheduleKind'])
                    }
                    className={INPUT_CLS}
                    style={INPUT_STYLE}
                  >
                    <option value="once">持续做到验收通过</option>
                    <option value="self-paced">自定步调（有进展就继续）</option>
                    <option value="interval">固定间隔</option>
                    <option value="cron">定时（cron）</option>
                  </select>
                </div>
                {form.scheduleKind === 'interval' && (
                  <div>
                    <label
                      className="block text-xs mb-1.5"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      间隔（分钟）
                    </label>
                    <input
                      type="number"
                      min={1}
                      value={form.everyMinutes}
                      onChange={(e) => setF('everyMinutes', e.target.value)}
                      className={INPUT_CLS}
                      style={INPUT_STYLE}
                    />
                  </div>
                )}
                {form.scheduleKind === 'cron' && (
                  <div>
                    <label
                      className="block text-xs mb-1.5"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      cron（分 时 日 月 周）
                    </label>
                    <input
                      value={form.cron}
                      onChange={(e) => setF('cron', e.target.value)}
                      className={`${INPUT_CLS} font-mono`}
                      style={INPUT_STYLE}
                    />
                  </div>
                )}
                <div>
                  <label
                    className="block text-xs mb-1.5"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    最大轮数
                  </label>
                  <input
                    type="number"
                    min={1}
                    value={form.maxTurns}
                    onChange={(e) => setF('maxTurns', e.target.value)}
                    className={INPUT_CLS}
                    style={INPUT_STYLE}
                  />
                </div>
                <div>
                  <label
                    className="block text-xs mb-1.5"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    权限档位
                  </label>
                  <select
                    value={form.tier}
                    onChange={(e) => setF('tier', e.target.value as DraftForm['tier'])}
                    className={INPUT_CLS}
                    style={INPUT_STYLE}
                  >
                    <option value="readonly">只读（不改文件）</option>
                    <option value="workspace">工作区（推荐）</option>
                    <option value="full">完全放行（谨慎）</option>
                  </select>
                </div>
              </div>

              {formError && (
                <div className="text-xs" style={{ color: 'var(--danger)' }}>
                  {formError}
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  onClick={() => !submitting && setWizardOpen(false)}
                  className="px-4 py-2 rounded-xl text-sm"
                  style={{ background: 'var(--bg-secondary)', color: 'var(--text-secondary)' }}
                >
                  取消
                </button>
                <button
                  onClick={() => void handleCreate(false)}
                  disabled={submitting}
                  className="px-4 py-2 rounded-xl text-sm"
                  style={{
                    background: 'var(--bg-secondary)',
                    color: 'var(--text)',
                    opacity: submitting ? 0.6 : 1,
                  }}
                >
                  创建（按计划自动跑）
                </button>
                <button
                  onClick={() => void handleCreate(true)}
                  disabled={submitting}
                  className="flex items-center gap-1.5 px-4 py-2 rounded-xl text-sm text-white"
                  style={{ background: 'var(--accent)', opacity: submitting ? 0.6 : 1 }}
                >
                  <Play size={14} /> 创建并立即运行
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

// ===== 任务详情 =====

interface DetailProps {
  mission: Mission
  timeline: MissionEvent[]
  answer: string
  setAnswer: (v: string) => void
  busy: string | null
  experts: ExpertInfo[]
  llm?: MissionLLMRequest
  onExpertsChanged: (mission?: Mission | null) => void
  onAction: (label: string, fn: () => Promise<unknown>) => Promise<void>
  onRespond: (id: string) => Promise<void>
  onDelete: (m: Mission) => Promise<void>
}

function MissionDetail({
  mission: m,
  timeline,
  answer,
  setAnswer,
  busy,
  experts,
  llm,
  onExpertsChanged,
  onAction,
  onRespond,
  onDelete,
}: DetailProps) {
  const meta = STATUS_META[m.status] || STATUS_META.draft
  const [showAllEvents, setShowAllEvents] = useState(false)
  // 里程碑视图：默认只显示里程碑 + 关键状态流转（创建/受阻/等待/完成），技术事件折叠
  const highlightEvents = useMemo(
    () =>
      timeline.filter((e) => {
        if (e.type === 'milestone') return true
        if (e.type === 'status') {
          const r = String(e.reason || '')
          return ['created', 'blocked', 'needs_user', 'done', 'paused', 'resumed'].includes(r)
        }
        if (e.type === 'escalation') return e.action !== 'resolved'
        if (e.type === 'report') return true
        if (e.type === 'decision') return true
        if (e.type === 'ask') return e.action === 'created' || e.action === 'received'
        if (e.type === 'suggestion') return e.action === 'adopted'
        if (e.type === 'workspace') return e.action === 'removed'
        return false
      }),
    [timeline]
  )
  const technicalCount = timeline.length - highlightEvents.length
  const esc = m.escalation && !m.escalation.resolvedAt ? m.escalation : null
  const gates = m.acceptance.gates || []
  const sectionCls = 'rounded-xl p-3.5'
  const sectionStyle: CSSProperties = { background: 'var(--bg-secondary)' }

  return (
    <div className="max-w-3xl mx-auto px-5 py-4 space-y-4">
      {/* 头部 */}
      <div className="flex items-start gap-3">
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2">
            <h2 className="text-base font-medium truncate">{m.title}</h2>
            <span
              className="px-2 py-0.5 rounded-full text-[10px] shrink-0"
              style={{ background: `${meta.color}22`, color: meta.color }}
            >
              {meta.label}
            </span>
          </div>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {(m.status === 'active' ||
            m.status === 'paused' ||
            m.status === 'draft' ||
            m.status === 'needs_user') && (
            <button
              onClick={() => void onAction('正在运行一轮…', () => runMissionNow(m.id))}
              disabled={!!busy}
              className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs text-white"
              style={{ background: 'var(--accent)', opacity: busy ? 0.6 : 1 }}
            >
              <Play size={13} /> 立即运行
            </button>
          )}
          {m.status === 'active' || m.status === 'running' ? (
            <button
              onClick={() => void onAction('正在暂停…', () => pauseMission(m.id))}
              disabled={!!busy}
              className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs"
              style={{ background: 'var(--bg-secondary)', color: 'var(--text-secondary)' }}
            >
              <Pause size={13} /> 暂停
            </button>
          ) : null}
          {m.status === 'paused' && (
            <button
              onClick={() => void onAction('正在恢复…', () => resumeMission(m.id))}
              disabled={!!busy}
              className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs"
              style={{ background: 'var(--bg-secondary)', color: 'var(--text-secondary)' }}
            >
              <Play size={13} /> 继续
            </button>
          )}
          {m.status === 'draft' && (
            <button
              onClick={() => void onAction('正在激活…', () => activateMission(m.id))}
              disabled={!!busy}
              className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs"
              style={{ background: 'var(--bg-secondary)', color: 'var(--text-secondary)' }}
            >
              激活
            </button>
          )}
          <button
            onClick={() => void onDelete(m)}
            disabled={!!busy}
            className="p-1.5 rounded-lg hover:opacity-70"
            style={{ color: 'var(--text-tertiary)' }}
            title="删除任务"
          >
            <Trash2 size={14} />
          </button>
        </div>
      </div>

      {/* 协作专家：一个任务可多位专家共同完成，也可按需要现场构建 */}
      <MissionExpertsCard
        mission={m}
        experts={experts}
        llm={llm}
        onChanged={onExpertsChanged}
      />

      {/* 目标：任务的核心，放在最前面最显眼的位置 */}
      <div
        className="rounded-xl p-3.5"
        style={{
          background: 'var(--bg-secondary)',
          borderLeft: '3px solid var(--accent)',
        }}
      >
        <div className="text-[11px] font-medium mb-1" style={{ color: 'var(--accent)' }}>
          目标
        </div>
        <div className="text-sm font-medium leading-relaxed whitespace-pre-wrap break-words">
          {m.objective}
        </div>
        {m.title && m.title !== m.objective && (
          <div className="text-[11px] mt-1.5" style={{ color: 'var(--text-tertiary)' }}>
            任务名：{m.title}
          </div>
        )}
      </div>

      {/* 状态提示 */}
      {(m.pausedReason || m.status === 'needs_user') && (
        <div
          className="px-3 py-2 rounded-lg text-xs flex items-start gap-2"
          style={{
            background: m.status === 'needs_user' ? 'rgba(249,115,22,0.1)' : 'var(--bg-secondary)',
            color: m.status === 'needs_user' ? '#f97316' : 'var(--text-secondary)',
          }}
        >
          <AlertCircle size={14} className="mt-0.5 shrink-0" />
          <span className="break-all">
            {m.pausedReason || '任务在等你提供只有本人才能给的东西'}
          </span>
        </div>
      )}

      {/* Escalation 收件箱卡片 */}
      {esc && (
        <div
          className={`${sectionCls} space-y-2`}
          style={{ background: 'rgba(249,115,22,0.08)', border: '1px solid rgba(249,115,22,0.35)' }}
        >
          <div className="flex items-center gap-2 text-xs font-medium" style={{ color: '#f97316' }}>
            <Send size={13} />
            {esc.blocking ? '需要你回复（任务已暂停等待）' : '需要你协助（任务会继续走别的路径）'}
            <span className="font-normal" style={{ color: 'var(--text-tertiary)' }}>
              {esc.kind}
            </span>
          </div>
          <div className="text-sm font-medium break-words">{esc.question}</div>
          {esc.tried.length > 0 && (
            <div className="text-xs" style={{ color: 'var(--text-secondary)' }}>
              <span style={{ color: 'var(--text-tertiary)' }}>已尝试：</span>
              {esc.tried.join('；')}
            </div>
          )}
          {esc.steps.length > 0 && (
            <div className="text-xs" style={{ color: 'var(--text-secondary)' }}>
              <span style={{ color: 'var(--text-tertiary)' }}>你需要做：</span>
              <ol className="list-decimal ml-4 mt-0.5 space-y-0.5">
                {esc.steps.map((s, i) => (
                  <li key={i} className="break-words">
                    {s}
                  </li>
                ))}
              </ol>
            </div>
          )}
          <div className="flex items-end gap-2">
            <textarea
              value={answer}
              onChange={(e) => setAnswer(e.target.value)}
              rows={2}
              placeholder="回复后任务会带着你的回答继续推进（如：key 已填好，继续）"
              className={INPUT_CLS}
              style={INPUT_STYLE}
            />
            <button
              onClick={() => void onRespond(m.id)}
              disabled={!!busy || !answer.trim()}
              className="px-3 py-2 rounded-lg text-xs text-white shrink-0"
              style={{ background: 'var(--accent)', opacity: busy || !answer.trim() ? 0.5 : 1 }}
            >
              回复并继续
            </button>
          </div>
        </div>
      )}

      {/* 元信息 */}
      <div className={sectionCls} style={sectionStyle}>
        <div className="grid grid-cols-2 gap-x-4 gap-y-2 text-xs">
          <div>
            <span style={{ color: 'var(--text-tertiary)' }}>推进方式：</span>
            {scheduleText(m.schedule)}
          </div>
          <div>
            <span style={{ color: 'var(--text-tertiary)' }}>轮次：</span>
            {m.turnsUsed} / {m.budget.maxTurns}
          </div>
          <div>
            <span style={{ color: 'var(--text-tertiary)' }}>下次运行：</span>
            {m.status === 'active' ? fmtTime(m.nextRunAt) : '—'}
          </div>
          <div>
            <span style={{ color: 'var(--text-tertiary)' }}>上次运行：</span>
            {fmtTime(m.lastRunAt)}
          </div>
          <div>
            <span style={{ color: 'var(--text-tertiary)' }}>权限档位：</span>
            {m.permissionTier === 'readonly'
              ? '只读'
              : m.permissionTier === 'full'
                ? '完全放行'
                : '工作区'}
          </div>
          <div className="truncate" title={m.workspace || ''}>
            <span style={{ color: 'var(--text-tertiary)' }}>工作区：</span>
            {m.workspace || '未指定'}
          </div>
        </div>
      </div>

      {/* 验收合同 */}
      <div className={sectionCls} style={sectionStyle}>
        <div className="text-xs font-medium mb-2">验收标准</div>
        <div className="space-y-1.5 text-xs">
          <div>
            <span style={{ color: 'var(--text-tertiary)' }}>终态：</span>
            {m.acceptance.outcome}
          </div>
          <div>
            <span style={{ color: 'var(--text-tertiary)' }}>证明方式：</span>
            {m.acceptance.verification || '—'}
          </div>
          {m.acceptance.constraints && (
            <div>
              <span style={{ color: 'var(--text-tertiary)' }}>不能破坏：</span>
              {m.acceptance.constraints}
            </div>
          )}
          {m.acceptance.boundaries && (
            <div>
              <span style={{ color: 'var(--text-tertiary)' }}>范围：</span>
              {m.acceptance.boundaries}
            </div>
          )}
          {m.acceptance.stopWhen && (
            <div>
              <span style={{ color: 'var(--text-tertiary)' }}>何时问人：</span>
              {m.acceptance.stopWhen}
            </div>
          )}
          <div>
            <span style={{ color: 'var(--text-tertiary)' }}>AI 判定：</span>
            {m.acceptance.judge ? '启用' : '关闭（只看验收命令）'}
          </div>
        </div>
        {gates.length > 0 && (
          <div className="mt-3 space-y-2">
            {gates.map((g) => {
              const r = g.lastResult
              const passed = r?.ok === true
              const failed = r && !r.ok
              const retries = g.retries ?? 3
              return (
                <div
                  key={g.id}
                  className="rounded-lg px-2.5 py-2"
                  style={{ background: 'var(--bg)', border: '1px solid var(--border)' }}
                >
                  <div className="flex items-center gap-2 text-xs">
                    {passed ? (
                      <CheckCircle2 size={13} style={{ color: '#22c55e' }} />
                    ) : failed ? (
                      <XCircle size={13} style={{ color: '#ef4444' }} />
                    ) : (
                      <Clock size={13} style={{ color: 'var(--text-tertiary)' }} />
                    )}
                    <code className="flex-1 truncate font-mono text-[11px]">{g.command}</code>
                    <span
                      className="text-[10px] shrink-0"
                      style={{ color: 'var(--text-tertiary)' }}
                    >
                      {passed
                        ? '通过'
                        : failed
                          ? `失败（退出码 ${r.exitCode ?? 'null'}，连续 ${g.consecutiveFailures || 0}/${retries}）`
                          : '未运行'}
                    </span>
                  </div>
                  {failed && r.outputTail && (
                    <pre
                      className="mt-1.5 text-[10px] font-mono whitespace-pre-wrap break-all max-h-28 overflow-y-auto rounded p-1.5"
                      style={{ background: 'var(--bg-secondary)', color: 'var(--text-secondary)' }}
                    >
                      {r.outputTail}
                    </pre>
                  )}
                  {g.frozenPaths && g.frozenPaths.length > 0 && (
                    <div className="text-[10px] mt-1" style={{ color: 'var(--text-tertiary)' }}>
                      冻结路径：{g.frozenPaths.join(', ')}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>

      {/* 追加验收项 */}
      {m.subgoals.length > 0 && (
        <div className={sectionCls} style={sectionStyle}>
          <div className="text-xs font-medium mb-2">追加验收项（运行中由专家自己补充）</div>
          <ul className="space-y-1 text-xs">
            {m.subgoals.map((s, i) => (
              <li key={i} className="flex items-start gap-1.5">
                <span style={{ color: 'var(--text-tertiary)' }}>·</span>
                <span className="break-words">{s}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* 最近一轮 */}
      {(m.lastReply || m.lastVerdict) && (
        <div className={sectionCls} style={sectionStyle}>
          <div className="text-xs font-medium mb-2">最近一轮</div>
          {m.lastVerdict && (
            <div className="text-xs mb-2">
              <span
                className="px-1.5 py-0.5 rounded mr-1.5 text-[10px]"
                style={{
                  background:
                    m.lastVerdict.verdict === 'done'
                      ? 'rgba(34,197,94,0.15)'
                      : m.lastVerdict.verdict === 'continue'
                        ? 'rgba(99,102,241,0.15)'
                        : 'rgba(249,115,22,0.15)',
                  color:
                    m.lastVerdict.verdict === 'done'
                      ? '#22c55e'
                      : m.lastVerdict.verdict === 'continue'
                        ? 'var(--accent)'
                        : '#f97316',
                }}
              >
                {m.lastVerdict.verdict}
              </span>
              {m.lastVerdict.reason}
              {m.lastVerdict.failOpen ? '（判定器不可用，按继续处理）' : ''}
            </div>
          )}
          {m.lastReply && (
            <pre
              className="text-xs whitespace-pre-wrap break-words max-h-64 overflow-y-auto"
              style={{ color: 'var(--text-secondary)' }}
            >
              {m.lastReply}
            </pre>
          )}
        </div>
      )}

      {/* 交付物 */}
      {m.artifacts.length > 0 && (
        <div className={sectionCls} style={sectionStyle}>
          <div className="text-xs font-medium mb-2">交付物（{m.artifacts.length}）</div>
          <ul className="space-y-1 text-xs">
            {m.artifacts.map((a) => (
              <li
                key={a}
                className="font-mono text-[11px] break-all"
                style={{ color: 'var(--text-secondary)' }}
              >
                {a}
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* 跨轮状态 */}
      {Object.keys(m.notepad || {}).length > 0 && (
        <div className={sectionCls} style={sectionStyle}>
          <div className="text-xs font-medium mb-2">跨轮状态（notepad）</div>
          <div className="space-y-1 text-xs">
            {Object.entries(m.notepad).map(([k, v]) => (
              <div key={k} className="break-all">
                <code className="font-mono text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                  {k}
                </code>
                ：<span style={{ color: 'var(--text-secondary)' }}>{v}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 时间线：默认只显示关键里程碑，技术事件折叠 */}
      <div className={sectionCls} style={sectionStyle}>
        <div className="flex items-center justify-between mb-2">
          <div className="text-xs font-medium">关键里程碑（{highlightEvents.length}）</div>
          {technicalCount > 0 && (
            <button
              onClick={() => setShowAllEvents((v) => !v)}
              className="text-[10px] px-2 py-0.5 rounded-md transition-colors hover:opacity-70"
              style={{ color: 'var(--text-tertiary)', background: 'var(--bg-secondary)' }}
            >
              {showAllEvents ? '仅看里程碑' : `显示全部 ${timeline.length} 条`}
            </button>
          )}
        </div>
        {(showAllEvents ? timeline : highlightEvents).length === 0 ? (
          <div className="text-xs" style={{ color: 'var(--text-tertiary)' }}>
            还没有里程碑记录
          </div>
        ) : (
          <div className="space-y-1.5">
            {(showAllEvents ? timeline : highlightEvents).map((e, i) => {
              const v = summarizeEvent(e)
              const isMilestone = e.type === 'milestone'
              return (
                <div
                  key={i}
                  className="flex items-start gap-2 text-[11px]"
                  style={
                    isMilestone
                      ? {
                          padding: '4px 6px',
                          margin: '0 -6px',
                          borderRadius: 6,
                          background: 'var(--bg-secondary)',
                        }
                      : undefined
                  }
                >
                  <span className="shrink-0 font-mono" style={{ color: 'var(--text-tertiary)' }}>
                    {e.at ? fmtTime(String(e.at)) : '--'}
                  </span>
                  <span
                    className="shrink-0 w-14"
                    style={{ color: toneColor(v.tone), fontWeight: isMilestone ? 600 : 400 }}
                  >
                    {v.label}
                  </span>
                  <span className="flex-1 break-all" style={{ color: 'var(--text-secondary)' }}>
                    {v.text}
                  </span>
                </div>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
