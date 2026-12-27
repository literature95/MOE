// MissionRunner：自治专家循环（跑一轮 → 确定性 Gate → Judge 判定 → 继续/停/升级）
// 复用 runTurn（独立会话，不污染聊天），状态与事件流落盘，可重启恢复
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { runTurn } from '../agent'
import { getAllTools } from '../tools/registry'
import { createPermissionHook, getPermissionManager, respondPermission } from '../permissions'
import { getExpert } from '../experts/manager'
import { recordExpertUsage } from '../experts/training'
import { buildExpertSystemPrompt } from '../skills/manager'
import { buildExpertWikiContext } from '../experts/launch'
import { buildExpertSkillSupplement } from '../experts/skill-supplement'
import type { AgentEvent, AgentLoopConfig, PermissionMode, ToolDef, TurnMessage } from '../types'
import { runWithMission } from './context'
import { formatGateFailures, runGates, type GatesOutcome } from './gates'
import { judgeMilestone, judgeMission } from './judge'
import {
  completeMilestone,
  currentMilestone,
  detectMilestones,
  hasMilestonePlan,
} from './milestones'
import { formatVaultBlock, appendJournal } from './memory-vault'
import { distillMissionToOkf } from '../experts/okf-distill'
import { buildProjectInjection } from '../projects/project-memory'
import { distillMissionToProject } from '../projects/project-distill'
import {
  HARNESS_CORE_TOOLS,
  harnessCheckIds,
  harnessHasMemoryLayer,
  harnessPromptBlock,
  harnessToolAllowlist,
  resolveMissionHarness,
} from '../harness/registry'
import {
  harnessChecksSummary,
  harnessFixGuidance,
  harnessHardFailures,
  harnessSoftHints,
  runHarnessChecks,
} from '../harness/checks'
import { appendHarnessUsage } from '../harness/usage'
import { formatChildrenSummary, listChildMissions, maybeWakeParent, pendingChildren } from './subtasks'
import {
  formatOpenGatesForPrompt,
  formatParentAnswerForPrompt,
  formatPendingAsksForParent,
} from './coordination'
import { isLocalLLM, preflightMission, resolveMissionLLM, type ResolvedLLM } from './llm'
import { computeNextRun, initialNextRun } from './next-run'
import { notifyMission } from './notify'
import {
  appendEvent,
  loadMission,
  saveMission,
  trimReply,
  updateMission,
} from './store'
import {
  AUTONOMY_RULES,
  COORDINATOR_CONTRACT,
  WORKER_CONTRACT,
  buildContinuationPrompt,
  buildKickoffPrompt,
  buildScheduledPrompt,
  formatGateSummaryForJudge,
  formatMemoryBlock,
  formatMilestoneBlock,
} from './prompts'
import { createCompactor, resolveContextWindow } from '../store/compaction'
import { loadConfig } from '../store/config'
import { MISSION_CONTRACT_VERSION } from './guide'
import {
  DEFAULT_SELF_PACE_MAX_MS,
  DEFAULT_SELF_PACE_MIN_MS,
  openDecisionGates,
  type Escalation,
  type Mission,
  type MissionEvent,
  type MissionVerdict,
} from './types'

/** 任务运行中不可用的工具（无人值守环境里会挂起或引发失控） */
const MISSION_EXCLUDED_TOOLS = new Set([
  'ask_user',
  'cron_create',
  'cron_list',
  'cron_delete',
  'enter_plan_mode',
  'exit_plan_mode',
  'mission_create',
])

/** workspace 档位也放行的资源自给工具：静态扫描与命令白名单已做护栏，专家可自行安装技能/MCP */
const MISSION_SELF_PROVISION_TOOLS = new Set(['skill_install', 'mcp_install'])

/** 任务权限档位对 ask 类工具的自动放行规则（readonly 一律拒绝；workspace 放行自给类；full 全放行） */
export function missionToolAutoAllowed(tier: Mission['permissionTier'], toolName: string): boolean {
  if (tier === 'full') return true
  if (tier === 'workspace' && MISSION_SELF_PROVISION_TOOLS.has(toolName)) return true
  return false
}

const inFlight = new Set<string>()
const controllers = new Map<string, AbortController>()

/** 事件驱动蒸馏：里程碑通过 / 任务完成时把经历沉淀进专家 OKF 记忆库（失败不影响主流程） */
function triggerOkfDistill(mission: Mission, reason: string): void {
  const ids = mission.expertIds?.length ? mission.expertIds : mission.expertId ? [mission.expertId] : []
  if (!ids.length) return
  try {
    const results = distillMissionToOkf(mission, ids)
    const written = results.reduce((acc, r) => acc + r.written.length, 0)
    if (written) {
      appendEvent(mission.id, {
        type: 'memory',
        action: 'okf_distill',
        key: reason,
        chars: written,
      })
    }
  } catch (e) {
    console.warn(`[okf-distill] ${mission.id}:`, (e as Error).message)
  }
}

/** 事件驱动蒸馏：里程碑通过 / 任务完成时把经历沉淀进项目层记忆（失败不影响主流程） */
function triggerProjectDistill(mission: Mission, reason: string): void {
  if (!mission.workspace) return
  try {
    const r = distillMissionToProject(mission)
    if (r.written.length) {
      appendEvent(mission.id, {
        type: 'memory',
        action: 'project_distill',
        key: reason,
        chars: r.written.length,
      })
    }
  } catch (e) {
    console.warn(`[project-distill] ${mission.id}:`, (e as Error).message)
  }
}

export function isMissionInFlight(id: string): boolean {
  return inFlight.has(id)
}

export function getInFlightMissionIds(): string[] {
  return [...inFlight]
}

// ===== 提示词与工具装配 =====

function stripChoicesHint(text: string): string {
  return text.replace(/\n*当你认为有多个可行方案时[\s\S]*$/m, '').trimEnd()
}

export function buildMissionSystemPrompt(mission: Mission): string {
  // Harness 记忆策略：决定额外注入了哪几层记忆（专家层 / 项目层；任务层恒开）
  const harness = resolveMissionHarness(mission)
  const wantExpertLayer = harnessHasMemoryLayer(harness, 'expert')
  const wantProjectLayer = harnessHasMemoryLayer(harness, 'project')
  // 协作专家：优先 expertIds，兼容旧单专家 expertId；按 id 去重并过滤已删除的专家
  const ids = mission.expertIds?.length ? mission.expertIds : mission.expertId ? [mission.expertId] : []
  const experts = [...new Set(ids)]
    .map((id) => getExpert(id))
    .filter((e): e is NonNullable<typeof e> => !!e)
  const curForQuery = currentMilestone(mission)
  const expertQuery = [
    mission.title || '',
    mission.objective || '',
    curForQuery?.label || '',
    curForQuery?.acceptance || '',
  ]
    .filter(Boolean)
    .join(' ')
  const base = experts.length
    ? experts
        .map((e) => {
          // 记忆策略决定注入了哪些层：专家层知识库只在需要时注入，避免上下文膨胀
          const wiki = wantExpertLayer ? buildExpertWikiContext(e.id, expertQuery) : ''
          return stripChoicesHint(buildExpertSystemPrompt('', e)) + buildExpertSkillSupplement(e.id) + wiki
        })
        .join('\n\n') +
      (experts.length > 1
        ? `\n\n## 多专家协作\n本任务同时内化了 ${experts.length} 位专家：${experts
            .map((e) => e.name)
            .join('、')}。根据当前子问题的性质调用对应专家的本能与准则；涉及交叉环节时让不同视角互相校验，产出统一、自洽的结果，不要自相矛盾。`
        : '')
    : '你是一个可靠、务实的智能助手，擅长自己查找资料、使用工具并把事情做完。'
  const isWorker = !!mission.parentId
  const hasChildren = !isWorker && listChildMissions(mission.id).length > 0
  const blocks: string[] = [AUTONOMY_RULES, `> 协作契约版本：mission contract v${MISSION_CONTRACT_VERSION}`]
  if (isWorker) blocks.push(WORKER_CONTRACT)
  if (hasChildren) blocks.push(COORDINATOR_CONTRACT)
  // Harness 组件：按任务类型注入的窄提示（比通用规则更具体，优先被遵守）
  const harnessBlock = harnessPromptBlock(harness)
  if (harnessBlock) blocks.push(harnessBlock)
  const memBlock = formatMemoryBlock(mission)
  if (memBlock) blocks.push(memBlock)
  const msBlock = formatMilestoneBlock(mission)
  if (msBlock) blocks.push(msBlock)
  try {
    // 任务层记忆恒开（就是本次任务自己的记忆）
    const vaultBlock = formatVaultBlock(mission)
    if (vaultBlock) blocks.push(vaultBlock)
  } catch (e) {
    console.warn('[mission] vault inject failed:', (e as Error).message)
  }
  // 项目层记忆：这个工作区自己的约定与决策（只在有工作区且策略允许时注入）
  if (mission.workspace && wantProjectLayer) {
    try {
      const projQuery = [
        mission.title || '',
        mission.objective || '',
        curForQuery?.label || '',
        curForQuery?.acceptance || '',
      ]
        .filter(Boolean)
        .join(' ')
      const projBlock = buildProjectInjection(mission.workspace, projQuery, { budgetChars: 2000 })
      if (projBlock) blocks.push(projBlock)
    } catch (e) {
      console.warn('[mission] project memory inject failed:', (e as Error).message)
    }
  }
  if (mission.ask && !mission.ask.answeredAt) {
    blocks.push(
      `## 待上级回答的提问\n- ${mission.ask.question}${mission.ask.options.length ? `（选项：${mission.ask.options.join(' / ')}）` : ''}\n回答到达前不要重复提问。`
    )
  }
  if (openDecisionGates(mission).length) blocks.push(formatOpenGatesForPrompt(mission))
  const meta = [
    '',
    '',
    ...blocks,
    '',
    `## 当前任务`,
    `- 任务 ID：${mission.id}`,
    `- 标题：${mission.title}`,
    `- 角色：${isWorker ? `子 Agent（父任务 ${mission.parentId}）` : hasChildren ? '协调者（已派生子任务）' : '独立任务'}`,
    mission.workspace ? `- 工作区：${mission.workspace}` : '- 工作区：未指定（仅可用非文件类工具）',
    `- 权限档位：${mission.permissionTier}`,
    `- 执行模式：${harness.name}（harness profile: ${harness.id}）`,
  ].join('\n')
  return base + meta
}

export function getMissionTools(mission: Mission): ToolDef[] {
  let tools = getAllTools(mission.workspace || undefined)
  tools = tools.filter((t) => !MISSION_EXCLUDED_TOOLS.has(t.name))
  if (mission.expertIds?.length || mission.expertId) tools = tools.filter((t) => t.category !== 'skill')
  // Harness 工具面收窄：按任务类型只给必要工具（小模型工具面越窄越准）
  const allow = harnessToolAllowlist(resolveMissionHarness(mission))
  if (allow) {
    const narrowed = tools.filter((t) => allow.has(t.name))
    // 安全兜底：收窄后不得低于核心工具面，避免把任务卡死
    if (narrowed.length >= HARNESS_CORE_TOOLS.length - 2) tools = narrowed
  }
  return tools
}

// ===== 运行态小工具 =====

function extractArtifacts(reply: string, toolFiles: string[]): string[] {
  const found = new Set<string>()
  const add = (p: string): void => {
    const cleaned = p.replace(/[.,;:)\]}'"`]+$/g, '')
    if (!cleaned) return
    try {
      if (fs.existsSync(cleaned) && fs.statSync(cleaned).isFile()) found.add(path.resolve(cleaned))
    } catch (_e) {
      /* 忽略 */
    }
  }
  for (const m of reply.matchAll(/[A-Za-z]:[\\/][^\s"'`<>|*?]+/g)) add(m[0])
  for (const m of reply.matchAll(/(?:^|[\s(（])(\/[^\s"'`<>|*?]+)/g)) add(m[1])
  for (const f of toolFiles) add(f)
  return [...found]
}

function summarizeArgs(args: unknown): string {
  try {
    const s = JSON.stringify(args ?? {})
    return s.length > 240 ? s.slice(0, 240) + '…' : s
  } catch (_e) {
    return ''
  }
}

function digestOf(text: string): string {
  return crypto.createHash('sha1').update(String(text || '')).digest('hex').slice(0, 16)
}

function makeEscalationId(): string {
  return `esc-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 6)}`
}

// ===== 状态控制 API（router 调用） =====

export function activateMission(id: string): Mission | null {
  const m = loadMission(id)
  if (!m) return null
  const now = new Date()
  m.status = 'active'
  m.pausedReason = undefined
  if (!m.nextRunAt) m.nextRunAt = initialNextRun(m, now)
  saveMission(m)
  appendEvent(id, { type: 'status', status: 'active', reason: 'activated' })
  return m
}

/** 级联暂停子任务：父任务真暂停时，未落定的子任务一起停下并中断在途请求 */
function cascadePause(id: string, reason: string, depth = 0): void {
  if (depth > 4) return
  for (const child of listChildMissions(id)) {
    if (child.status === 'done' || child.status === 'blocked' || child.status === 'failed') continue
    const c = loadMission(child.id)
    if (!c) continue
    if (c.status === 'paused' && !(c.pausedReason || '').startsWith('父任务暂停')) continue
    if (c.status !== 'paused') {
      c.status = 'paused'
      c.nextRunAt = undefined
    }
    c.pausedReason = `父任务暂停：${reason}`.slice(0, 200)
    saveMission(c)
    appendEvent(c.id, { type: 'status', status: 'paused', reason: c.pausedReason })
    const cc = controllers.get(c.id)
    if (cc) cc.abort()
    cascadePause(c.id, reason, depth + 1)
  }
}

/** 级联恢复被子任务：只恢复因父任务暂停而停下的子任务，不打扰用户单独暂停的子任务 */
function cascadeResume(id: string, depth = 0): void {
  if (depth > 4) return
  for (const child of listChildMissions(id)) {
    const c = loadMission(child.id)
    if (!c) continue
    if (c.status === 'paused' && (c.pausedReason || '').startsWith('父任务暂停')) {
      c.status = 'active'
      c.pausedReason = undefined
      c.nextRunAt = new Date().toISOString()
      saveMission(c)
      appendEvent(c.id, { type: 'status', status: 'active', reason: '父任务恢复' })
    }
    cascadeResume(c.id, depth + 1)
  }
}

export function pauseMission(id: string, reason = 'paused by user'): Mission | null {
  const m = loadMission(id)
  if (!m) return null
  m.status = 'paused'
  m.pausedReason = reason
  m.nextRunAt = undefined
  saveMission(m)
  appendEvent(id, { type: 'status', status: 'paused', reason })
  const c = controllers.get(id)
  if (c) c.abort()
  cascadePause(id, reason)
  return m
}

export function resumeMission(id: string): Mission | null {
  const m = loadMission(id)
  if (!m) return null
  if (m.status !== 'paused' && m.status !== 'needs_user') return m
  m.status = 'active'
  m.pausedReason = undefined
  m.nextRunAt = new Date().toISOString()
  saveMission(m)
  appendEvent(id, { type: 'status', status: 'active', reason: 'resumed' })
  cascadeResume(id)
  return m
}

/** 回答 escalation：记录答案、解除阻塞、立即续跑 */
export function respondEscalation(id: string, answer: string): Mission | null {
  const m = loadMission(id)
  if (!m) return null
  const now = new Date().toISOString()
  const ans = String(answer || '').trim()
  if (m.escalation) {
    m.escalation.answer = ans
    m.escalation.resolvedAt = now
    appendEvent(id, { type: 'escalation', action: 'resolved', id: m.escalation.id, answer: ans })
  }
  if (m.status === 'needs_user') {
    m.status = 'active'
    m.nextRunAt = now
    m.pausedReason = undefined
    appendEvent(id, { type: 'status', status: 'active', reason: 'escalation answered' })
  }
  // 把回答作为下一轮提示的一部分：记入 notepad，续跑提示会带上
  if (ans) m.notepad = { ...m.notepad, last_user_answer: ans.slice(0, 2000) }
  saveMission(m)
  return m
}

// ===== 入站事件触发（webhook / 外部事件唤醒任务） =====

export interface MissionTriggerInput {
  /** 事件名（如 new_email / rss_update / form_submitted） */
  event?: string
  /** 事件载荷（任意 JSON，会截断后写入提示词） */
  payload?: unknown
  /** 来源标识（如 webhook 名称、外部系统名） */
  source?: string
}

export type MissionTriggerResult =
  | { ok: true; queued: true; mission: Mission }
  | { ok: false; error: string; mission?: Mission }

/**
 * 外部事件触发任务：记录事件并把任务排到立即执行（由调度器下一 tick 拾取，不阻塞 HTTP 响应）。
 * 仅 active（或正在 running，排到本轮之后）任务可触发；paused/draft 需先 activate/resume。
 */
export function triggerMission(id: string, input: MissionTriggerInput = {}): MissionTriggerResult {
  const m = loadMission(id)
  if (!m) return { ok: false, error: 'mission not found' }
  if (m.status === 'done') return { ok: false, error: 'mission is done', mission: m }
  if (m.status === 'paused' || m.status === 'draft' || m.status === 'blocked' || m.status === 'needs_user') {
    return {
      ok: false,
      error: `mission is ${m.status}（请先 activate / resume 后再触发）`,
      mission: m,
    }
  }
  const now = new Date().toISOString()
  const event = String(input.event || 'webhook').slice(0, 120)
  let payloadText = ''
  try {
    payloadText = typeof input.payload === 'string' ? input.payload : JSON.stringify(input.payload ?? null)
  } catch (_e) {
    payloadText = String(input.payload ?? '')
  }
  const trigger = {
    event,
    source: String(input.source || '').slice(0, 120) || undefined,
    payload: payloadText.slice(0, 2000),
    at: now,
  }
  m.notepad = { ...m.notepad, pending_trigger: JSON.stringify(trigger).slice(0, 4000) }
  m.nextRunAt = now
  if (m.status !== 'running') m.status = 'active'
  saveMission(m)
  appendEvent(id, {
    type: 'trigger',
    event,
    source: trigger.source || '',
    payload: trigger.payload,
  })
  return { ok: true, queued: true, mission: m }
}

/** 把 notepad.pending_trigger 渲染成提示词块（无触发时返回空串） */
export function formatPendingTrigger(raw: string | undefined): string {
  if (!raw) return ''
  let event = 'webhook'
  let source = ''
  let payload = ''
  let at = ''
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>
    event = String(obj.event || event)
    source = String(obj.source || '')
    payload = typeof obj.payload === 'string' ? obj.payload : JSON.stringify(obj.payload ?? '')
    at = String(obj.at || '')
  } catch (_e) {
    payload = String(raw)
  }
  const lines = [
    '## 外部事件触发',
    '有外部事件触发了本次运行：',
    `- 事件：${event}${source ? `（来源：${source}）` : ''}`,
    at ? `- 时间：${at}` : '',
    `- 内容：${payload || '（空）'}`,
    '请结合事件内容推进目标；如果事件与目标无关，说明判断后继续原有进度。',
  ]
  return lines.filter(Boolean).join('\n')
}

// ===== 单轮执行 =====

export interface RunMissionOptions {
  signal?: AbortSignal
  /** 调度触发时用于选择提示词（定时任务用定时提示） */
  source?: 'scheduler' | 'manual'
}

export interface RunMissionResult {
  ran: boolean
  skipped?: string
  mission?: Mission
}

export async function runMissionTurn(id: string, opts: RunMissionOptions = {}): Promise<RunMissionResult> {
  if (inFlight.has(id)) return { ran: false, skipped: 'in-flight' }
  let mission = loadMission(id)
  if (!mission) return { ran: false, skipped: 'not-found' }
  if (mission.status !== 'active' && mission.status !== 'running') {
    return { ran: false, skipped: `status:${mission.status}`, mission }
  }
  const now = new Date()
  // 预算 / 截止时间
  if (mission.turnsUsed >= mission.budget.maxTurns) {
    mission.status = 'paused'
    mission.pausedReason = `轮次预算耗尽（${mission.turnsUsed}/${mission.budget.maxTurns}），可 resume 重置计数或调高预算`
    mission.nextRunAt = undefined
    saveMission(mission)
    appendEvent(id, { type: 'status', status: 'paused', reason: mission.pausedReason })
    return { ran: false, skipped: 'budget', mission }
  }
  if (mission.budget.deadline) {
    const dl = new Date(mission.budget.deadline)
    if (!Number.isNaN(dl.getTime()) && now.getTime() > dl.getTime()) {
      mission.status = 'paused'
      mission.pausedReason = `已过截止时间 ${mission.budget.deadline}`
      mission.nextRunAt = undefined
      saveMission(mission)
      appendEvent(id, { type: 'status', status: 'paused', reason: mission.pausedReason })
      return { ran: false, skipped: 'deadline', mission }
    }
  }
  // 预检：模型 / 工作区
  const pre = preflightMission(mission)
  if (!pre.ok) {
    mission.status = 'blocked'
    mission.pausedReason = pre.error
    mission.nextRunAt = undefined
    saveMission(mission)
    appendEvent(id, { type: 'status', status: 'blocked', reason: pre.error })
    await notifyMission(mission, { kind: 'blocked', summary: pre.error || 'preflight failed' })
    return { ran: false, skipped: 'preflight', mission }
  }
  if (mission.workspace && !fs.existsSync(mission.workspace)) {
    mission.status = 'blocked'
    mission.pausedReason = `工作区不存在：${mission.workspace}`
    mission.nextRunAt = undefined
    saveMission(mission)
    appendEvent(id, { type: 'status', status: 'blocked', reason: mission.pausedReason })
    await notifyMission(mission, { kind: 'blocked', summary: mission.pausedReason })
    return { ran: false, skipped: 'workspace', mission }
  }
  const llm = resolveMissionLLM(mission) as ResolvedLLM

  inFlight.add(id)
  const controller = new AbortController()
  controllers.set(id, controller)
  const signal = controller.signal
  if (opts.signal) {
    if (opts.signal.aborted) controller.abort()
    else opts.signal.addEventListener('abort', () => controller.abort(), { once: true })
  }

  const turnNo = mission.turnsUsed + 1
  mission.status = 'running'
  mission.turnsUsed = turnNo
  mission.lastRunAt = now.toISOString()
  mission.nextRunAt = undefined
  saveMission(mission)
  appendEvent(id, { type: 'turn_start', turn: turnNo, source: opts.source || 'manual' })

  // 工具与权限
  const workspace = mission.workspace || ''
  if (workspace) {
    try {
      const { setWorkspace } = await import('../tools/registry')
      setWorkspace(workspace)
      const { ensureMcp } = await import('../tools/mcp')
      await ensureMcp(workspace)
    } catch (e) {
      console.warn('[mission] workspace/mcp init:', (e as Error).message)
    }
  }
  const baseTools = getMissionTools(mission)
  // Layer 8 子智能体：任务内也可派发子 agent（含 expert:<id> 加载已内化专家作为独立智能体）
  // 延迟 require：与 agent.ts 相同，避免 registry 提前加载造成循环依赖拿到未初始化导出
  let tools = baseTools
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { createAgentTool } = require('../tools/agent-tool') as typeof import('../tools/agent-tool')
    tools = [
      ...baseTools,
      createAgentTool({
        llm: {
          provider: llm.provider,
          base_url: llm.base_url,
          api_key: llm.api_key,
          model: llm.model,
          temperature: llm.temperature,
          max_tokens: llm.max_tokens,
        },
        tools: baseTools,
        workspace: workspace || undefined,
        maxTurns: 60,
      }),
    ]
  } catch (e) {
    console.warn('[mission] agent tool init failed:', (e as Error).message)
  }
  const tier = mission.permissionTier
  const mode: PermissionMode = tier === 'readonly' ? 'plan' : 'bypass'
  const beforeToolCall = createPermissionHook(getPermissionManager(), {
    mode,
    tools,
    workspace: workspace || undefined,
    onRequest: (req) => {
      const allow = missionToolAutoAllowed(tier, req.toolName)
      appendEvent(id, {
        type: 'permission',
        tool: req.toolName,
        reason: req.reason,
        decision: allow ? 'allow' : 'deny',
      })
      respondPermission(req.requestId, allow, false)
    },
  })

  // 提示词
  const userPrompt =
    mission.schedule.kind === 'once' && turnNo === 1
      ? buildKickoffPrompt(mission)
      : turnNo === 1
        ? buildScheduledPrompt(mission)
        : buildContinuationPrompt(mission, {
            reason: mission.lastVerdict?.reason,
            gateFailures: formatGateFailures(
              (mission.acceptance.gates || [])
                .filter((g) => g.lastResult && !g.lastResult.ok)
                .map((g) => ({
                  gateId: g.id,
                  command: g.command,
                  ok: false,
                  exitCode: g.lastResult!.exitCode,
                  outputTail: g.lastResult!.outputTail,
                  durationMs: g.lastResult!.durationMs || 0,
                  consecutiveFailures: g.consecutiveFailures || 0,
                  exhausted: false,
                  at: g.lastResult!.at,
                }))
            ),
          })
  // 用户回答（escalation）注入续跑提示
  let promptWithAnswer =
    mission.notepad.last_user_answer && turnNo > 1
      ? `${userPrompt}\n\n## 用户对你上一个问题的回答\n${mission.notepad.last_user_answer}`
      : userPrompt
  // 子任务：父任务/用户对提问的回答注入本轮提示
  if (mission.parentId) {
    const parentAnswerBlock = formatParentAnswerForPrompt(mission)
    if (parentAnswerBlock) promptWithAnswer = `${promptWithAnswer}\n\n${parentAnswerBlock}`
  }
  // 外部事件触发（webhook）注入本轮提示，消费后清除避免重复
  if (mission.notepad.pending_trigger) {
    const triggerBlock = formatPendingTrigger(mission.notepad.pending_trigger)
    if (triggerBlock) promptWithAnswer = `${promptWithAnswer}\n\n${triggerBlock}`
    const nextNotepad = { ...mission.notepad }
    delete nextNotepad.pending_trigger
    mission.notepad = nextNotepad
    saveMission(mission)
  }
  // 并行子 Agent：把子任务结果摘要注入父任务（唤醒汇总轮时尤其关键）
  const childrenForPrompt = listChildMissions(id)
  if (childrenForPrompt.length) {
    promptWithAnswer = `${promptWithAnswer}\n\n## 子 Agent 子任务结果\n${formatChildrenSummary(childrenForPrompt)}`
    const asksBlock = formatPendingAsksForParent(childrenForPrompt)
    if (asksBlock) promptWithAnswer = `${promptWithAnswer}\n\n${asksBlock}`
  }

  // 上下文压缩：任务链路复用聊天链路的压缩器，避免 16K 上下文被历史撑满截断
  let contextWindow = resolveContextWindow(llm.provider, llm.model)
  let maybeCompact: AgentLoopConfig['maybeCompact']
  try {
    const cfg = loadConfig() as { contextWindow?: number }
    const override = typeof cfg.contextWindow === 'number' && cfg.contextWindow > 0 ? cfg.contextWindow : undefined
    contextWindow = resolveContextWindow(llm.provider, llm.model, override)
    if (!override && isLocalLLM(llm)) contextWindow = Math.min(contextWindow, 16_384)
    const compactor = createCompactor({
      provider: llm.provider,
      base_url: llm.base_url || '',
      api_key: llm.api_key || '',
      model: llm.model,
      temperature: llm.temperature,
      contextWindow,
      workspace: workspace || '',
    })
    maybeCompact = (ctx, sig) => compactor.maybeCompact(ctx, sig)
  } catch (e) {
    console.warn('[mission] compactor init failed:', (e as Error).message)
  }

  const config: AgentLoopConfig = {
    systemPrompt: buildMissionSystemPrompt(mission),
    messages: [{ role: 'user', content: promptWithAnswer } as TurnMessage],
    tools,
    provider: llm.provider,
    base_url: llm.base_url || '',
    api_key: llm.api_key || '',
    model: llm.model,
    temperature: llm.temperature,
    max_tokens: llm.max_tokens,
    maxTurns: 60,
    contextWindow,
    maybeCompact,
    beforeToolCall,
  }

  let finalReply = ''
  let lastAssistantText = ''
  let runStopReason: string = 'stop'
  const toolFiles: string[] = []
  const toolEvents: MissionEvent[] = []
  const toolArgsById = new Map<string, Record<string, unknown>>()
  try {
    const finalMessages = await runWithMission(id, () =>
      runTurn(config, signal, (ev: AgentEvent) => {
        if (ev.type === 'message_end' && ev.message.role === 'assistant' && ev.message.content?.trim()) {
          lastAssistantText = ev.message.content
        } else if (ev.type === 'tool_execution_start') {
          toolArgsById.set(ev.toolCallId, (ev.args || {}) as Record<string, unknown>)
        } else if (ev.type === 'tool_execution_end') {
          toolEvents.push({
            at: new Date().toISOString(),
            type: 'tool',
            name: ev.toolName,
            ok: !ev.isError,
            result: String(ev.result || '').slice(0, 300),
          })
          const a = toolArgsById.get(ev.toolCallId) || {}
          const written = a.path || a.file_path
          if ((ev.toolName === 'write_file' || ev.toolName === 'edit_file') && written) {
            const p = String(written)
            toolFiles.push(path.isAbsolute(p) ? p : path.join(workspace || process.cwd(), p))
          }
        }
      })
    )
    const lastMsg = finalMessages[finalMessages.length - 1]
    if (lastMsg?.role === 'assistant') {
      runStopReason = lastMsg.stopReason || 'stop'
      finalReply = lastMsg.content || ''
    }
    if (!finalReply) {
      for (let i = finalMessages.length - 1; i >= 0; i--) {
        const msg = finalMessages[i]
        if (msg.role === 'assistant' && msg.content?.trim()) {
          finalReply = msg.content
          break
        }
      }
    }
    if (!finalReply) finalReply = lastAssistantText
  } catch (e) {
    runStopReason = 'error'
    appendEvent(id, { type: 'error', message: (e as Error).message })
  }
  for (const te of toolEvents) appendEvent(id, te)

  // 训练层：记录本次任务运行（输入/输出/结果），供专家自训练
  try {
    const expertIds = mission.expertIds?.length
      ? mission.expertIds
      : mission.expertId
        ? [mission.expertId]
        : []
    for (const eid of new Set(expertIds)) {
      recordExpertUsage(eid, {
        source: 'mission',
        outcome: runStopReason === 'error' ? 'fail' : 'success',
        input: promptWithAnswer,
        output: finalReply,
        missionId: id,
      })
    }
  } catch (_e) {
    /* 使用记录失败不影响主流程 */
  }

  const finish = (result: RunMissionResult): RunMissionResult => {
    inFlight.delete(id)
    controllers.delete(id)
    return result
  }

  // 重新读取：运行期间任务工具（mission_update / resource_request）与外部操作（pause/删除）可能已改写任务
  const fresh = loadMission(id)
  if (!fresh) {
    // 运行中被删除：不再回写
    return finish({ ran: true, mission })
  }
  if (fresh.status === 'paused' || signal.aborted) {
    fresh.status = 'paused'
    fresh.pausedReason = fresh.pausedReason || '运行中被暂停'
    fresh.nextRunAt = undefined
    saveMission(fresh)
    appendEvent(id, { type: 'status', status: 'paused', reason: fresh.pausedReason })
    return finish({ ran: true, mission: fresh })
  }
  mission = fresh

  // 运行态回写
  mission.lastReply = trimReply(finalReply)
  for (const a of extractArtifacts(finalReply, toolFiles)) {
    if (!mission.artifacts.includes(a)) {
      mission.artifacts.push(a)
      appendEvent(id, { type: 'artifact', path: a })
    }
  }
  appendEvent(id, {
    type: 'turn_end',
    turn: turnNo,
    stop: runStopReason,
    reply: mission.lastReply.slice(0, 1500),
    tools: toolEvents.length,
  })

  // 里程碑自动打点：扫描工作区字数/收入，跨阈值的写 milestone 事件（去重）；失败不影响主流程
  try {
    detectMilestones(mission)
  } catch (e) {
    console.warn(`[milestone] detect failed ${id}:`, (e as Error).message)
  }

  // 记忆库进展日志：把本轮结果压成一行追加（跨轮长期记忆，自动限长）
  try {
    if (finalReply.trim()) appendJournal(id, `第${turnNo}轮：${finalReply.trim().slice(0, 300)}`)
  } catch (e) {
    console.warn(`[mission] journal append failed ${id}:`, (e as Error).message)
  }

  // 阻塞型 escalation：工具层已经提出且未解决 → 直接进入 needs_user，跳过验收与 judge
  if (mission.escalation && !mission.escalation.resolvedAt && mission.escalation.blocking) {
    mission.status = 'needs_user'
    mission.nextRunAt = undefined
    saveMission(mission)
    appendEvent(id, { type: 'status', status: 'needs_user', reason: mission.escalation.question })
    await notifyMission(mission, { kind: 'needs_user', summary: mission.escalation.question })
    return finish({ ran: true, mission })
  }

  // 阻塞型提问（mission_ask blocking）：子任务等待上级回答 → waiting 并唤醒父任务
  if (mission.ask && !mission.ask.answeredAt && mission.ask.blocking) {
    mission.status = 'waiting'
    mission.nextRunAt = undefined
    saveMission(mission)
    appendEvent(id, {
      type: 'status',
      status: 'waiting',
      reason: `等待上级回答提问：${mission.ask.question.slice(0, 120)}`,
    })
    if (mission.parentId) {
      try {
        maybeWakeParent(mission, { reason: 'ask' })
      } catch (e) {
        console.warn(`[mission] wake parent (ask) failed ${id}:`, (e as Error).message)
      }
    }
    return finish({ ran: true, mission })
  }

  // 未裁决的决策门：子任务 → 等待上级裁决并唤醒父任务；根任务 → needs_user 等用户裁决
  const openGates = openDecisionGates(mission)
  if (openGates.length) {
    if (mission.parentId) {
      mission.status = 'waiting'
      mission.nextRunAt = undefined
      saveMission(mission)
      appendEvent(id, {
        type: 'status',
        status: 'waiting',
        reason: `等待上级裁决 ${openGates.length} 个决策门`,
      })
      try {
        maybeWakeParent(mission, { reason: 'gate' })
      } catch (e) {
        console.warn(`[mission] wake parent (gate) failed ${id}:`, (e as Error).message)
      }
      return finish({ ran: true, mission })
    }
    const question = `决策门待裁决：${openGates
      .map((g) => `${g.question}${g.options.length ? `（可选：${g.options.join(' / ')}）` : ''}`)
      .join('；')}`
    mission.status = 'needs_user'
    mission.nextRunAt = undefined
    if (!mission.escalation || mission.escalation.resolvedAt) {
      const esc: Escalation = {
        id: makeEscalationId(),
        kind: 'blocked',
        question,
        tried: [],
        steps: [],
        blocking: true,
        createdAt: new Date().toISOString(),
      }
      mission.escalation = esc
      appendEvent(id, { type: 'escalation', ...esc })
    }
    saveMission(mission)
    appendEvent(id, { type: 'status', status: 'needs_user', reason: question })
    await notifyMission(mission, { kind: 'needs_user', summary: question })
    return finish({ ran: true, mission })
  }

  // 并行子 Agent：有尚未落定的子任务 → 父任务进入等待（跳过 gate/judge），子任务全部完成后由 maybeWakeParent 唤醒汇总
  const pending = pendingChildren(id)
  if (pending.length) {
    mission.status = 'waiting'
    mission.nextRunAt = undefined
    saveMission(mission)
    appendEvent(id, { type: 'status', status: 'waiting', reason: `等待 ${pending.length} 个子 Agent 完成` })
    return finish({ ran: true, mission })
  }

  // 运行中被暂停（真暂停）：不再执行 gate / judge，直接落 paused
  if (signal.aborted) {
    mission.status = 'paused'
    mission.pausedReason = mission.pausedReason || '运行中被暂停'
    mission.nextRunAt = undefined
    saveMission(mission)
    appendEvent(id, { type: 'status', status: 'paused', reason: mission.pausedReason })
    return finish({ ran: true, mission })
  }

  // ① 确定性 Gate（先于 judge）
  let gatesOutcome: GatesOutcome | null = null
  if (mission.acceptance.gates.length) {
    gatesOutcome = await runGates(mission, signal)
    for (const r of gatesOutcome.results) appendEvent(id, { type: 'gate', ...r })
    saveMission(mission)
    if (signal.aborted) {
      mission.status = 'paused'
      mission.pausedReason = mission.pausedReason || '运行中被暂停'
      mission.nextRunAt = undefined
      saveMission(mission)
      appendEvent(id, { type: 'status', status: 'paused', reason: mission.pausedReason })
      return finish({ ran: true, mission })
    }
    if (gatesOutcome.exhausted) {
      const failed = gatesOutcome.results.find((r) => !r.ok)
      mission.status = 'paused'
      mission.pausedReason = `验收命令连续失败达到重试上限：${failed?.command || ''}`
      mission.nextRunAt = undefined
      saveMission(mission)
      appendEvent(id, { type: 'status', status: 'paused', reason: mission.pausedReason })
      await notifyMission(mission, { kind: 'paused', summary: mission.pausedReason })
      return finish({ ran: true, mission })
    }
  }

  // ①·b Harness 确定性检查：能用程序判定的验收项由程序判定，不交给模型自评
  const harnessProfile = resolveMissionHarness(mission)
  const checkIds = harnessCheckIds(harnessProfile)
  const checkResults = checkIds.length
    ? runHarnessChecks(checkIds, { mission, workspace, reply: finalReply })
    : []
  const hardFailures = harnessHardFailures(checkResults)
  const softHints = harnessSoftHints(checkResults)
  if (checkResults.length) {
    mission.harnessChecks = checkResults.map((r) => ({
      id: r.id,
      ok: r.ok,
      severity: r.severity,
      detail: r.detail,
      fix: r.fix,
    }))
    saveMission(mission)
    appendEvent(id, {
      type: 'memory',
      action: 'harness_check',
      key: harnessProfile.id,
      chars: 0,
      passed: hardFailures.length === 0,
      summary: harnessChecksSummary(checkResults),
    })
  }

  // ② 判定：有里程碑计划时按「当前里程碑的验收标准」逐级推进；否则走整体 judge
  let verdict: MissionVerdict
  const gateSummary = formatGateSummaryForJudge(gatesOutcome?.results || [])
  if (gatesOutcome && !gatesOutcome.ok) {
    const failedCmds = gatesOutcome.results.filter((r) => !r.ok).map((r) => r.gateId).join(', ')
    verdict = {
      verdict: 'continue',
      reason: `验收命令未通过（gate ${failedCmds}），按输出修复后重试`,
      at: new Date().toISOString(),
    }
  } else if (hardFailures.length) {
    verdict = {
      verdict: 'continue',
      reason: `确定性检查未通过（${hardFailures.map((h) => h.id).join('、')}）：${hardFailures
        .map((h) => h.detail)
        .join('；')}。${harnessFixGuidance(hardFailures)}`,
      at: new Date().toISOString(),
    }
  } else if (hasMilestonePlan(mission)) {
    const cur = currentMilestone(mission)
    if (!cur) {
      verdict = { verdict: 'done', reason: '全部里程碑已通过验收', at: new Date().toISOString() }
    } else {
      const mv = await judgeMilestone(mission, cur, finalReply, gateSummary, llm, signal)
      if (signal.aborted) {
        mission.status = 'paused'
        mission.pausedReason = mission.pausedReason || '运行中被暂停'
        mission.nextRunAt = undefined
        saveMission(mission)
        appendEvent(id, { type: 'status', status: 'paused', reason: mission.pausedReason })
        return finish({ ran: true, mission })
      }
      if (mv.passed) {
        const done = completeMilestone(mission, cur.id, mv.evidence || mv.reason)
        const next = currentMilestone(mission)
        saveMission(mission)
        triggerOkfDistill(mission, `milestone:${cur.label}`)
        triggerProjectDistill(mission, `milestone:${cur.label}`)
        verdict = next
          ? {
              verdict: 'continue',
              reason: `里程碑「${cur.label}」已通过验收（${mv.reason}）。进入下一个里程碑「${next.label}」，先推进它的一小步。`,
              at: new Date().toISOString(),
            }
          : {
              verdict: 'done',
              reason: `全部里程碑已通过验收（最后：${done?.label || cur.label}：${mv.reason}）`,
              at: new Date().toISOString(),
            }
      } else {
        verdict = {
          verdict: 'continue',
          reason: `当前里程碑「${cur.label}」未通过验收：${mv.reason}。继续围绕它的验收标准推进一个小步骤。`,
          at: new Date().toISOString(),
        }
      }
    }
  } else if (mission.acceptance.judge) {
    verdict = await judgeMission(mission, finalReply, gateSummary, llm, signal)
  } else {
    verdict = {
      verdict: 'done',
      reason: gatesOutcome?.ok ? '确定性验收通过（未启用 judge）' : '未启用 judge，按完成处理',
      at: new Date().toISOString(),
    }
  }
  if (runStopReason === 'error' && verdict.verdict === 'continue') {
    verdict.reason = `模型调用出错，稍后重试：${verdict.reason}`
  }
  // 软性建议不阻塞判定，但写进理由，下一轮提示会带着它
  if (softHints.length && verdict.verdict === 'continue') {
    verdict.reason += `（建议改进：${harnessFixGuidance(softHints)}）`
  }
  mission.lastVerdict = verdict
  appendEvent(id, { type: 'verdict', ...verdict })

  // Harness 复盘：记录本轮选型与检查表现，供后续改进（harness2 的可改进 harness）
  try {
    appendHarnessUsage({
      at: new Date().toISOString(),
      missionId: id,
      profile: harnessProfile.id,
      turn: turnNo,
      checks: checkResults.map((r) => ({ id: r.id, ok: r.ok, severity: r.severity })),
      checksOk: hardFailures.length === 0,
      tools: toolEvents.length,
      stop: runStopReason,
      verdict: verdict.verdict,
      reason: verdict.reason.slice(0, 300),
    })
  } catch (e) {
    console.warn('[harness-usage] record failed:', (e as Error).message)
  }

  // ③ 应用判定
  const after = new Date()
  const recurring = mission.schedule.kind !== 'once'
  switch (verdict.verdict) {
    case 'done': {
      if (recurring) {
        mission.status = 'active'
        mission.nextRunAt = computeNextRun(mission, after)
        saveMission(mission)
        appendEvent(id, { type: 'status', status: 'active', reason: 'run done (recurring schedule)' })
        await notifyMission(mission, { kind: 'run_done', summary: verdict.reason })
      } else {
        mission.status = 'done'
        mission.doneAt = after.toISOString()
        mission.nextRunAt = undefined
        mission.pausedReason = undefined
        saveMission(mission)
        if (!mission.milestones?.length) {
          triggerOkfDistill(mission, 'mission_done')
          triggerProjectDistill(mission, 'mission_done')
        }
        appendEvent(id, { type: 'status', status: 'done', reason: verdict.reason })
        await notifyMission(mission, { kind: 'done', summary: verdict.reason })
      }
      break
    }
    case 'needs_user': {
      mission.status = 'needs_user'
      mission.nextRunAt = undefined
      if (!mission.escalation || mission.escalation.resolvedAt) {
        const esc: Escalation = {
          id: makeEscalationId(),
          kind: 'blocked',
          question: verdict.reason,
          tried: [],
          steps: [],
          blocking: true,
          createdAt: after.toISOString(),
        }
        mission.escalation = esc
        appendEvent(id, { type: 'escalation', ...esc })
      }
      saveMission(mission)
      appendEvent(id, { type: 'status', status: 'needs_user', reason: verdict.reason })
      await notifyMission(mission, { kind: 'needs_user', summary: mission.escalation.question })
      break
    }
    case 'blocked': {
      mission.status = 'blocked'
      mission.pausedReason = verdict.reason
      mission.nextRunAt = undefined
      saveMission(mission)
      appendEvent(id, { type: 'status', status: 'blocked', reason: verdict.reason })
      await notifyMission(mission, { kind: 'blocked', summary: verdict.reason })
      break
    }
    default: {
      // continue / wait：自定步调按「回复摘要是否变化」指数退避
      if (mission.schedule.kind === 'self-paced') {
        const min = mission.schedule.minIntervalMs ?? DEFAULT_SELF_PACE_MIN_MS
        const max = mission.schedule.maxIntervalMs ?? DEFAULT_SELF_PACE_MAX_MS
        const digest = digestOf(mission.lastReply || '')
        const prevPace = mission.selfPaceMs ?? min
        mission.selfPaceMs = digest === mission.lastDigest ? Math.min(max, prevPace * 2) : min
        mission.lastDigest = digest
      }
      mission.status = 'active'
      mission.nextRunAt = computeNextRun(mission, after)
      saveMission(mission)
      appendEvent(id, { type: 'status', status: 'active', reason: 'continue' })
      break
    }
  }
  // 子 Agent 落定 → 若父任务在等待且所有兄弟子任务都已完成，唤醒父任务汇总
  if (mission.parentId) {
    try {
      maybeWakeParent(mission)
    } catch (e) {
      console.warn(`[mission] wake parent failed ${id}:`, (e as Error).message)
    }
  }
  return finish({ ran: true, mission })
}

/** 立即运行（draft/paused/active 可用）：先置为 active 再跑一轮 */
export async function runMissionNow(id: string, opts: RunMissionOptions = {}): Promise<RunMissionResult> {
  const m = loadMission(id)
  if (!m) return { ran: false, skipped: 'not-found' }
  if (m.status === 'draft' || m.status === 'paused') {
    m.status = 'active'
    m.pausedReason = undefined
    m.nextRunAt = new Date().toISOString()
    saveMission(m)
    appendEvent(id, { type: 'status', status: 'active', reason: 'run-now' })
  }
  return runMissionTurn(id, opts)
}

/** 更新任务配置（供 mission_update 工具 / API 复用） */
export function patchMission(id: string, patch: Parameters<typeof updateMission>[1]): Mission | null {
  return updateMission(id, patch)
}
