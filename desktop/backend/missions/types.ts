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
  /** 专家 id（experts/manager.ts）；缺省用默认助手提示 */
  expertId?: string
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
  /** 跨轮状态（游标等），单值 ≤16KB、总 ≤64KB */
  notepad: Record<string, string>
  /** 最近一轮最终回复（≤4000 字符） */
  lastReply?: string
  lastVerdict?: MissionVerdict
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

/**
 * 里程碑定义：时间线只展示这些关键节点（创建/开写/发布/字数阶梯/收入阶梯/第一读者…）。
 * kind=auto 由 runner 每轮扫描工作区自动打点；kind=manual 由专家调用 mission_update(add_milestone) 主动打点。
 */
export interface MilestoneDef {
  id: string
  label: string
  /** 阶段分组（如 创作/发布/收入），前端按此归类展示 */
  stage?: string
  /** 自动打点来源：words=工作区字数；money=收入；manual=专家主动 */
  kind: 'words' | 'money' | 'manual'
  /** 触发阈值（words/money 用；manual 可省略） */
  target?: number
  /** 单位（字/元），仅展示用 */
  unit?: string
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

/** 归一化里程碑清单：去掉无效项，id 去重，target 取正数 */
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
    const kind = (['words', 'money', 'manual'].includes(str(o.kind)) ? str(o.kind) : 'manual') as MilestoneDef['kind']
    const def: MilestoneDef = { id, label, kind }
    if (typeof o.stage === 'string' && o.stage.trim()) def.stage = o.stage.trim()
    if (typeof o.unit === 'string' && o.unit.trim()) def.unit = o.unit.trim()
    const target = num(o.target)
    if (target && target > 0) def.target = target
    seen.add(id)
    out.push(def)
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
