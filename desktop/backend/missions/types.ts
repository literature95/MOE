// 自治专家（Mission）类型契约：目标 + 验收合同 → 持续自动完成的闭环
// 纯类型 + 归一化函数；不依赖任何后端模块，供 store / runner / router / 前端共享形状

export type MissionStatus =
  | 'draft'
  | 'active'
  | 'running'
  | 'waiting'
  | 'needs_user'
  | 'paused'
  | 'done'
  | 'blocked'
  | 'failed'

/** 任务权限档位：readonly=仅只读/planSafe；workspace=工作区内可写、危险操作拒绝；full=危险操作也放行（不推荐） */
export type MissionPermissionTier = 'readonly' | 'workspace' | 'full'

export interface GateResult {
  ok: boolean
  exitCode: number | null
  /** 输出尾部（≤3KB），gate 失败时作为下一轮输入 */
  outputTail: string
  at: string
  durationMs?: number
  /** 冻结路径被改动时的违规描述（此时不执行命令直接判失败） */
  frozenViolation?: string
}

export interface QualityGate {
  id: string
  /** shell 命令，退出码 0 视为通过 */
  command: string
  /** 相对任务工作区的执行目录（缺省为工作区根） */
  cwd?: string
  /** 超时（默认 300000ms，上限 600000ms） */
  timeoutMs?: number
  /** 连续失败达到该次数后自动暂停（默认 3） */
  retries?: number
  /** 冻结路径：首次执行时快照 sha256，之后每次执行前后校验，被改动即失败 */
  frozenPaths?: string[]
  /** 冻结快照（相对路径 → sha256），运行时维护 */
  frozenSnapshot?: Record<string, string>
  /** 连续失败计数（运行时维护，通过后清零） */
  consecutiveFailures?: number
  lastResult?: GateResult
}

export interface AcceptanceContract {
  /** 唯一必须为真的终态 */
  outcome: string
  /** 用什么证明（命令/产物/检查项） */
  verification: string
  /** 不能破坏什么 */
  constraints?: string
  /** 范围：目录/工具/系统 */
  boundaries?: string
  /** 什么情况下停下来问人 */
  stopWhen?: string
  /** 确定性验收命令，先于 judge 执行 */
  gates: QualityGate[]
  /** 是否启用 LLM 判定（默认 true） */
  judge: boolean
}

export type MissionScheduleKind = 'once' | 'interval' | 'cron' | 'self-paced'

export interface MissionSchedule {
  kind: MissionScheduleKind
  /** once：可选的最早开始时间（ISO） */
  at?: string
  /** interval：间隔毫秒 */
  everyMs?: number
  /** cron：5 段表达式（分 时 日 月 周） */
  cron?: string
  /** self-paced：自定步调下限（默认 60000） */
  minIntervalMs?: number
  /** self-paced：自定步调上限（默认 900000） */
  maxIntervalMs?: number
}

export interface MissionBudget {
  /** 最大续跑轮数（默认 100） */
  maxTurns: number
  maxTokens?: number
  maxCostUsd?: number
  /** 截止时间（ISO），过期后暂停 */
  deadline?: string
}

export interface Escalation {
  id: string
  kind: 'credential' | 'decision' | 'payment' | 'human_action' | 'blocked'
  /** 一句话说清要什么 */
  question: string
  /** 已经试过什么 */
  tried: string[]
  /** 人要做的最小步骤（带链接/命令） */
  steps: string[]
  /** true=暂停任务等待；false=挂进收件箱、任务继续走别的路径 */
  blocking: boolean
  createdAt: string
  resolvedAt?: string
  answer?: string
}

/** 任务级模型配置（缺省用 config.json 的 activeModelId 对应条目） */
export interface MissionLLM {
  provider: string
  base_url?: string
  api_key?: string
  model: string
  temperature?: number
  max_tokens?: number
}

/** 子 Agent 回执（worker_done）：子任务结束前必须主动上报的结构化结果 */
export interface MissionReport {
  outcome: 'succeeded' | 'failed'
  summary: string
  /** 改动/产出的文件（相对或绝对路径） */
  files: string[]
  at: string
  /** 上报时所在轮次（防陈旧回执结算后续轮次） */
  turn?: number
}

/** 子 Agent 向父任务提出的问题（ask）；父任务或用户回答后子任务继续 */
export interface MissionAsk {
  id: string
  question: string
  options: string[]
  /** true=子任务暂停等待回答；false=提问后继续干别的 */
  blocking: boolean
  createdAt: string
  answer?: string
  denied?: boolean
  reason?: string
  answeredAt?: string
  answeredBy?: 'parent' | 'user'
}

/** 决策门（decision gate）：阻塞任务直到有明确裁决；首个裁决生效，重复不同答案报冲突 */
export interface DecisionGate {
  id: string
  question: string
  options: string[]
  createdAt: string
  createdBy: string
  status: 'open' | 'resolved'
  resolution?: string
  reason?: string
  resolvedAt?: string
  resolvedBy?: string
}

/** 任务记忆：人设（稳定约束）与记忆（沉淀的事实/偏好/教训）分层；previous 供整理后撤销 */
export interface MissionMemory {
  persona?: string
  notes?: string
  updatedAt?: string
  lastUpkeepAt?: string
  previous?: { persona?: string; notes?: string; at: string; reason: string }
}

/** 只读巡检生成的建议 */
export interface MissionSuggestion {
  id: string
  text: string
  at: string
  status: 'new' | 'dismissed' | 'adopted'
}

/** 事件触发规则：外部事件（webhook / GitHub / CI）匹配后自动唤醒任务；支持 `github.*` 与 `*` 通配 */
export interface MissionTriggerRule {
  event: string
  source?: string
}

export type MissionVerdictName = 'done' | 'continue' | 'wait' | 'needs_user' | 'blocked'

export interface MissionVerdict {
  verdict: MissionVerdictName
  reason: string
  at: string
  /** judge 不可用时的 fail-open 标记（按 continue 处理） */
  failOpen?: boolean
}

export interface Mission {
  id: string
  /** 父任务 id：由父任务经 mission_spawn 派生的并行子 Agent */
  parentId?: string
  /** 专家 id（experts/manager.ts）；缺省用默认助手提示（兼容旧单专家字段） */
  expertId?: string
  /** 协作专家 id 列表：一个任务可由多个专家共同参与；缺省时回退到 expertId */
  expertIds?: string[]
  title: string
  /** 用户只写这个：一句话目标 */
  objective: string
  acceptance: AcceptanceContract
  schedule: MissionSchedule
  budget: MissionBudget
  permissionTier: MissionPermissionTier
  workspace?: string
  llm?: MissionLLM
  status: MissionStatus
  turnsUsed: number
  /** 运行中追加的验收项（mission_update add_subgoal / API） */
  subgoals: string[]
  /** 关键里程碑定义；时间线只展示这些节点 + 关键状态（缺省按通用默认集） */
  milestones?: MilestoneDef[]
  /** 交付物绝对路径（回复中识别 + mission_update 登记） */
  artifacts: string[]
  escalation?: Escalation
  /** 结构化回执（mission_report）；子任务结束前必须上报 */
  report?: MissionReport
  /** 待回答/已回答的向上提问（mission_ask） */
  ask?: MissionAsk
  /** 决策门列表（mission_gate） */
  decisionGates?: DecisionGate[]
  /** 分层记忆：人设 + 记忆（可整理/撤销） */
  memory?: MissionMemory
  /** 只读巡检建议 */
  suggestions?: MissionSuggestion[]
  /** 事件触发规则（webhook / GitHub / CI） */
  triggers?: MissionTriggerRule[]
  /** 跨轮状态（游标等），单值 ≤16KB、总 ≤64KB */
  notepad: Record<string, string>
  /** 最近一轮最终回复（≤4000 字符） */
  lastReply?: string
  lastVerdict?: MissionVerdict
  /** Harness 选型：缺省按目标自动判定（writing/research/code/general），可显式指定 */
  harnessProfile?: string
  /** 最近一轮的确定性检查结果（供下一轮提示与复盘使用） */
  harnessChecks?: { id: string; ok: boolean; severity: string; detail: string; fix?: string }[]
  /** self-paced 当前间隔 */
  selfPaceMs?: number
  /** 上一轮回复摘要（判断是否有进展，用于自定步调退避） */
  lastDigest?: string
  pausedReason?: string
  createdAt: string
  updatedAt: string
  lastRunAt?: string
  nextRunAt?: string
  doneAt?: string
}

export type MissionEventType =
  | 'status'
  | 'turn_start'
  | 'tool'
  | 'turn_end'
  | 'gate'
  | 'verdict'
  | 'escalation'
  | 'artifact'
  | 'spawn'
  | 'milestone'
  | 'notify'
  | 'permission'
  | 'trigger'
  | 'error'
  | 'report'
  | 'ask'
  | 'decision'
  | 'memory'
  | 'suggestion'
  | 'workspace'

/**
 * 里程碑定义：时间线只展示这些关键节点（创建/开写/发布/字数阶梯/收入阶梯/第一读者…）。
 * kind=auto 由 runner 每轮扫描工作区自动打点；kind=manual 由专家调用 mission_update(add_milestone) 主动打点。
 */
export interface MilestoneDef {
  id: string
  label: string
  /** 阶段分组（如 创作/发布/收入），前端按此归类展示 */
  stage?: string
  /** 自动打点来源：words=工作区字数；money=收入；manual=专家主动；criteria=按验收标准由判定器确认 */
  kind: 'words' | 'money' | 'manual' | 'criteria'
  /** 触发阈值（words/money 用；manual/criteria 可省略） */
  target?: number
  /** 单位（字/元），仅展示用 */
  unit?: string
  /** 里程碑验收标准：怎样算完成这个里程碑（由大模型决定） */
  acceptance?: string
  /** 推进状态：pending 未开始 / active 进行中 / done 已通过验收 */
  status?: 'pending' | 'active' | 'done'
  /** 通过验收的证据（判定器/模型给出） */
  evidence?: string
  doneAt?: string
  /** 拆出的下一步小步骤（每轮只推进一小步并落盘） */
  steps?: string[]
}

export interface MissionEvent {
  at?: string
  type: MissionEventType
  [key: string]: unknown
}

// ===== 常量 =====

export const DEFAULT_MAX_TURNS = 100
export const DEFAULT_GATE_TIMEOUT_MS = 300_000
export const MAX_GATE_TIMEOUT_MS = 600_000
export const DEFAULT_GATE_RETRIES = 3
export const DEFAULT_SELF_PACE_MIN_MS = 60_000
export const DEFAULT_SELF_PACE_MAX_MS = 900_000
export const MAX_NOTEPAD_VALUE_CHARS = 16 * 1024
export const MAX_NOTEPAD_TOTAL_CHARS = 64 * 1024
export const MAX_REPLY_KEEP_CHARS = 4000
export const MAX_GATE_OUTPUT_TAIL = 3000
export const MAX_REPORT_SUMMARY_CHARS = 2000
export const MAX_REPORT_FILES = 50
export const MAX_ASK_OPTIONS = 8
export const MAX_DECISION_GATES = 20
export const MAX_MEMORY_CHARS = 8000
export const MAX_SUGGESTIONS = 20
export const MAX_TRIGGERS = 20
export const MAX_MILESTONES = 24
export const MAX_MILESTONE_STEPS = 8
export const MAX_MILESTONE_ACCEPTANCE_CHARS = 800

const VALID_SCHEDULE_KINDS: MissionScheduleKind[] = ['once', 'interval', 'cron', 'self-paced']
const VALID_TIERS: MissionPermissionTier[] = ['readonly', 'workspace', 'full']

function str(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}

/** 归一化验收合同：缺省 outcome/verification 回落目标文本；gates 统一补 id 与默认值 */
export function normalizeAcceptance(input: unknown, objective: string): AcceptanceContract {
  const raw = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
  const rawGates = Array.isArray(raw.gates) ? raw.gates : []
  const gates: QualityGate[] = []
  rawGates.forEach((g, i) => {
    const obj = (g && typeof g === 'object' ? g : { command: String(g ?? '') }) as Record<string, unknown>
    const command = str(obj.command).trim()
    if (!command) return
    const gate: QualityGate = {
      id: str(obj.id) || `g${i + 1}`,
      command,
    }
    if (typeof obj.cwd === 'string' && obj.cwd) gate.cwd = obj.cwd
    if (num(obj.timeoutMs)) gate.timeoutMs = num(obj.timeoutMs)
    if (num(obj.retries)) gate.retries = num(obj.retries)
    if (Array.isArray(obj.frozenPaths)) {
      gate.frozenPaths = obj.frozenPaths.map((p) => String(p)).filter(Boolean)
    }
    if (obj.frozenSnapshot && typeof obj.frozenSnapshot === 'object') {
      gate.frozenSnapshot = obj.frozenSnapshot as Record<string, string>
    }
    if (num(obj.consecutiveFailures)) gate.consecutiveFailures = num(obj.consecutiveFailures)
    if (obj.lastResult && typeof obj.lastResult === 'object') {
      gate.lastResult = obj.lastResult as GateResult
    }
    gates.push(gate)
  })
  return {
    outcome: str(raw.outcome).trim() || objective,
    verification: str(raw.verification).trim() || (gates.length ? '验收命令全部退出码为 0' : '由判定器确认目标达成'),
    constraints: str(raw.constraints).trim() || undefined,
    boundaries: str(raw.boundaries).trim() || undefined,
    stopWhen: str(raw.stopWhen).trim() || undefined,
    gates,
    judge: raw.judge === undefined ? true : raw.judge !== false,
  }
}

export function normalizeSchedule(input: unknown): MissionSchedule {
  const raw = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
  const kind = VALID_SCHEDULE_KINDS.includes(raw.kind as MissionScheduleKind)
    ? (raw.kind as MissionScheduleKind)
    : 'once'
  const s: MissionSchedule = { kind }
  if (typeof raw.at === 'string' && raw.at) s.at = raw.at
  if (kind === 'interval') {
    const every = num(raw.everyMs)
    s.everyMs = Math.max(1000, every ?? 3_600_000)
  }
  if (kind === 'cron') {
    s.cron = str(raw.cron).trim() || '0 9 * * *'
  }
  if (kind === 'self-paced') {
    const min = Math.max(1000, num(raw.minIntervalMs) ?? DEFAULT_SELF_PACE_MIN_MS)
    const max = Math.max(min, num(raw.maxIntervalMs) ?? DEFAULT_SELF_PACE_MAX_MS)
    s.minIntervalMs = min
    s.maxIntervalMs = max
  }
  return s
}

export function normalizeBudget(input: unknown): MissionBudget {
  const raw = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
  const b: MissionBudget = {
    maxTurns: Math.max(1, Math.floor(num(raw.maxTurns) ?? DEFAULT_MAX_TURNS)),
  }
  if (num(raw.maxTokens)) b.maxTokens = num(raw.maxTokens)
  if (num(raw.maxCostUsd)) b.maxCostUsd = num(raw.maxCostUsd)
  if (typeof raw.deadline === 'string' && raw.deadline) b.deadline = raw.deadline
  return b
}

export function normalizeTier(input: unknown): MissionPermissionTier {
  return VALID_TIERS.includes(input as MissionPermissionTier)
    ? (input as MissionPermissionTier)
    : 'workspace'
}

/** 归一化里程碑清单：去掉无效项，id 去重，target 取正数；每个里程碑可带独立验收标准与状态 */
export function normalizeMilestones(input: unknown): MilestoneDef[] | undefined {
  if (!Array.isArray(input)) return undefined
  const out: MilestoneDef[] = []
  const seen = new Set<string>()
  for (const raw of input) {
    if (!raw || typeof raw !== 'object') continue
    const o = raw as Record<string, unknown>
    const id = str(o.id).trim()
    const label = str(o.label).trim()
    if (!id || !label || seen.has(id)) continue
    const kind = (
      ['words', 'money', 'manual', 'criteria'].includes(str(o.kind)) ? str(o.kind) : 'manual'
    ) as MilestoneDef['kind']
    const def: MilestoneDef = { id, label, kind }
    if (typeof o.stage === 'string' && o.stage.trim()) def.stage = o.stage.trim()
    if (typeof o.unit === 'string' && o.unit.trim()) def.unit = o.unit.trim()
    const target = num(o.target)
    if (target && target > 0) def.target = target
    const acceptance = str(o.acceptance).trim()
    if (acceptance) def.acceptance = acceptance.slice(0, MAX_MILESTONE_ACCEPTANCE_CHARS)
    if (o.status === 'pending' || o.status === 'active' || o.status === 'done') def.status = o.status
    if (typeof o.evidence === 'string' && o.evidence.trim()) def.evidence = o.evidence.trim().slice(0, 800)
    if (typeof o.doneAt === 'string' && o.doneAt) def.doneAt = o.doneAt
    if (Array.isArray(o.steps)) {
      const steps: string[] = []
      for (const s of o.steps) {
        const v = str(s).trim()
        if (v && !steps.includes(v)) steps.push(v.slice(0, 300))
        if (steps.length >= MAX_MILESTONE_STEPS) break
      }
      if (steps.length) def.steps = steps
    }
    seen.add(id)
    out.push(def)
    if (out.length >= MAX_MILESTONES) break
  }
  return out
}

/** 归一化回执：outcome 只认 succeeded/failed，summary 必填，files 去重限量 */
export function normalizeReport(input: unknown): MissionReport | undefined {
  if (!input || typeof input !== 'object') return undefined
  const o = input as Record<string, unknown>
  const outcome = o.outcome === 'failed' ? 'failed' : o.outcome === 'succeeded' ? 'succeeded' : null
  const summary = str(o.summary).trim()
  if (!outcome || !summary) return undefined
  const files: string[] = []
  if (Array.isArray(o.files)) {
    for (const f of o.files) {
      const p = str(f).trim()
      if (p && !files.includes(p)) files.push(p)
      if (files.length >= MAX_REPORT_FILES) break
    }
  }
  const report: MissionReport = {
    outcome,
    summary: summary.slice(0, MAX_REPORT_SUMMARY_CHARS),
    files,
    at: str(o.at) || new Date().toISOString(),
  }
  if (num(o.turn) !== undefined) report.turn = num(o.turn)
  return report
}

/** 归一化向上提问（ask） */
export function normalizeAsk(input: unknown): MissionAsk | undefined {
  if (!input || typeof input !== 'object') return undefined
  const o = input as Record<string, unknown>
  const id = str(o.id).trim()
  const question = str(o.question).trim()
  if (!id || !question) return undefined
  const options: string[] = []
  if (Array.isArray(o.options)) {
    for (const opt of o.options) {
      const v = str(opt).trim()
      if (v && !options.includes(v)) options.push(v)
      if (options.length >= MAX_ASK_OPTIONS) break
    }
  }
  const ask: MissionAsk = {
    id,
    question: question.slice(0, 1000),
    options,
    blocking: o.blocking !== false,
    createdAt: str(o.createdAt) || new Date().toISOString(),
  }
  if (typeof o.answer === 'string') ask.answer = o.answer.slice(0, 2000)
  if (o.denied === true) ask.denied = true
  if (typeof o.reason === 'string' && o.reason.trim()) ask.reason = o.reason.trim().slice(0, 1000)
  if (typeof o.answeredAt === 'string' && o.answeredAt) ask.answeredAt = o.answeredAt
  if (o.answeredBy === 'parent' || o.answeredBy === 'user') ask.answeredBy = o.answeredBy
  return ask
}

/** 归一化决策门列表 */
export function normalizeDecisionGates(input: unknown): DecisionGate[] | undefined {
  if (!Array.isArray(input)) return undefined
  const out: DecisionGate[] = []
  const seen = new Set<string>()
  for (const raw of input) {
    if (!raw || typeof raw !== 'object') continue
    const o = raw as Record<string, unknown>
    const id = str(o.id).trim()
    const question = str(o.question).trim()
    if (!id || !question || seen.has(id)) continue
    const options: string[] = []
    if (Array.isArray(o.options)) {
      for (const opt of o.options) {
        const v = str(opt).trim()
        if (v && !options.includes(v)) options.push(v)
        if (options.length >= MAX_ASK_OPTIONS) break
      }
    }
    const gate: DecisionGate = {
      id,
      question: question.slice(0, 1000),
      options,
      createdAt: str(o.createdAt) || new Date().toISOString(),
      createdBy: str(o.createdBy) || '',
      status: o.status === 'resolved' ? 'resolved' : 'open',
    }
    if (typeof o.resolution === 'string') gate.resolution = o.resolution.slice(0, 2000)
    if (typeof o.reason === 'string' && o.reason.trim()) gate.reason = o.reason.trim().slice(0, 1000)
    if (typeof o.resolvedAt === 'string' && o.resolvedAt) gate.resolvedAt = o.resolvedAt
    if (typeof o.resolvedBy === 'string' && o.resolvedBy) gate.resolvedBy = o.resolvedBy
    seen.add(id)
    out.push(gate)
    if (out.length >= MAX_DECISION_GATES) break
  }
  return out
}

/** 归一化分层记忆 */
export function normalizeMemory(input: unknown): MissionMemory | undefined {
  if (!input || typeof input !== 'object') return undefined
  const o = input as Record<string, unknown>
  const mem: MissionMemory = {}
  if (typeof o.persona === 'string') mem.persona = o.persona.slice(0, MAX_MEMORY_CHARS)
  if (typeof o.notes === 'string') mem.notes = o.notes.slice(0, MAX_MEMORY_CHARS)
  if (typeof o.updatedAt === 'string' && o.updatedAt) mem.updatedAt = o.updatedAt
  if (typeof o.lastUpkeepAt === 'string' && o.lastUpkeepAt) mem.lastUpkeepAt = o.lastUpkeepAt
  if (o.previous && typeof o.previous === 'object') {
    const p = o.previous as Record<string, unknown>
    const at = str(p.at)
    if (at) {
      mem.previous = {
        at,
        reason: str(p.reason) || 'upkeep',
        ...(typeof p.persona === 'string' ? { persona: p.persona.slice(0, MAX_MEMORY_CHARS) } : {}),
        ...(typeof p.notes === 'string' ? { notes: p.notes.slice(0, MAX_MEMORY_CHARS) } : {}),
      }
    }
  }
  return Object.keys(mem).length ? mem : undefined
}

/** 归一化巡检建议 */
export function normalizeSuggestions(input: unknown): MissionSuggestion[] | undefined {
  if (!Array.isArray(input)) return undefined
  const out: MissionSuggestion[] = []
  const seen = new Set<string>()
  for (const raw of input) {
    if (!raw || typeof raw !== 'object') continue
    const o = raw as Record<string, unknown>
    const id = str(o.id).trim()
    const text = str(o.text).trim()
    if (!id || !text || seen.has(id)) continue
    const status = (['new', 'dismissed', 'adopted'].includes(str(o.status)) ? str(o.status) : 'new') as MissionSuggestion['status']
    out.push({ id, text: text.slice(0, 500), at: str(o.at) || new Date().toISOString(), status })
    seen.add(id)
    if (out.length >= MAX_SUGGESTIONS) break
  }
  return out
}

/** 归一化事件触发规则（去空、去重） */
export function normalizeTriggers(input: unknown): MissionTriggerRule[] | undefined {
  if (!Array.isArray(input)) return undefined
  const out: MissionTriggerRule[] = []
  const seen = new Set<string>()
  for (const raw of input) {
    if (!raw || typeof raw !== 'object') continue
    const o = raw as Record<string, unknown>
    const event = str(o.event).trim()
    if (!event) continue
    const source = str(o.source).trim() || undefined
    const key = `${event.toLowerCase()}|${(source || '').toLowerCase()}`
    if (seen.has(key)) continue
    seen.add(key)
    const rule: MissionTriggerRule = { event }
    if (source) rule.source = source
    out.push(rule)
    if (out.length >= MAX_TRIGGERS) break
  }
  return out
}

export function normalizeNotepad(input: unknown): Record<string, string> {
  const raw = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
  const out: Record<string, string> = {}
  let total = 0
  for (const [k, v] of Object.entries(raw)) {
    const val = String(v ?? '').slice(0, MAX_NOTEPAD_VALUE_CHARS)
    if (total + val.length > MAX_NOTEPAD_TOTAL_CHARS) break
    out[k] = val
    total += val.length
  }
  return out
}

export function isTerminalStatus(s: MissionStatus): boolean {
  return s === 'done' || s === 'blocked' || s === 'failed'
}

export function isRunnableStatus(s: MissionStatus): boolean {
  return s === 'active'
}

/** 是否有待回答的向上提问 */
export function hasPendingAsk(m: Mission): boolean {
  return !!m.ask && !m.ask.answeredAt
}

/** 当前未裁决的决策门 */
export function openDecisionGates(m: Mission): DecisionGate[] {
  return (m.decisionGates || []).filter((g) => g.status === 'open')
}
