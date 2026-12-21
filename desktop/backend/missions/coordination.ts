// 多 Agent 协作契约（仿 Orca 编排模型）：
// - 回执（worker_done）：mission_report 记录结构化结果，子任务结束前必须上报
// - 提问（ask）：子任务向父任务提问（带选项），父任务/用户回答后子任务继续
// - 决策门（decision gate）：阻塞任务直到有明确裁决，首个裁决生效，重复不同答案报冲突
import { randomUUID } from 'crypto'
import { appendEvent, loadMission, saveMission } from './store'
import {
  MAX_ASK_OPTIONS,
  MAX_DECISION_GATES,
  normalizeReport,
  openDecisionGates,
  type DecisionGate,
  type Mission,
  type MissionAsk,
  type MissionReport,
} from './types'

function newId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`
}

// ===== 回执 =====

export interface ReportInput {
  outcome: 'succeeded' | 'failed'
  summary: string
  files?: string[]
}

export type ReportResult =
  | { ok: true; report: MissionReport }
  | { ok: false; error: string }

/** 记录结构化回执（mission_report 工具 / API 共用） */
export function recordMissionReport(missionId: string, input: ReportInput): ReportResult {
  const m = loadMission(missionId)
  if (!m) return { ok: false, error: '任务不存在' }
  const outcome = input.outcome === 'failed' ? 'failed' : input.outcome === 'succeeded' ? 'succeeded' : null
  if (!outcome) return { ok: false, error: 'outcome 只能是 succeeded 或 failed' }
  const summary = String(input.summary || '').trim()
  if (!summary) return { ok: false, error: 'summary 必填（做了什么 / 发现了什么 / 还剩什么）' }
  const report = normalizeReport({
    outcome,
    summary,
    files: Array.isArray(input.files) ? input.files : [],
    at: new Date().toISOString(),
    turn: m.turnsUsed,
  })
  if (!report) return { ok: false, error: '回执内容无效' }
  m.report = report
  saveMission(m)
  appendEvent(missionId, {
    type: 'report',
    outcome: report.outcome,
    summary: report.summary,
    files: report.files,
    turn: report.turn ?? m.turnsUsed,
    parentId: m.parentId || '',
  })
  return { ok: true, report }
}

// ===== 提问（ask） =====

export interface AskInput {
  question: string
  options?: string[]
  blocking?: boolean
}

export type AskResult =
  | { ok: true; ask: MissionAsk; parentId: string }
  | { ok: false; error: string }

function cleanOptions(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  for (const x of raw) {
    const v = String(x ?? '').trim()
    if (v && !out.includes(v)) out.push(v)
    if (out.length >= MAX_ASK_OPTIONS) break
  }
  return out
}

/** 子任务向父任务提问；父任务被唤醒后可用 mission_answer 回答 */
export function askParent(missionId: string, input: AskInput): AskResult {
  const m = loadMission(missionId)
  if (!m) return { ok: false, error: '任务不存在' }
  if (!m.parentId) {
    return { ok: false, error: '只有子任务能向父任务提问；根任务需要人协助请用 resource_request' }
  }
  if (m.ask && !m.ask.answeredAt) {
    return { ok: false, error: `已有未回答的提问（${m.ask.id}），请等待父任务回答` }
  }
  const question = String(input.question || '').trim()
  if (!question) return { ok: false, error: 'question 必填' }
  const ask: MissionAsk = {
    id: newId('ask'),
    question: question.slice(0, 1000),
    options: cleanOptions(input.options),
    blocking: input.blocking !== false,
    createdAt: new Date().toISOString(),
  }
  m.ask = ask
  saveMission(m)
  appendEvent(missionId, {
    type: 'ask',
    action: 'created',
    id: ask.id,
    question: ask.question,
    options: ask.options,
    blocking: ask.blocking,
    parentId: m.parentId,
  })
  appendEvent(m.parentId, {
    type: 'ask',
    action: 'received',
    id: ask.id,
    childId: missionId,
    title: m.title,
    question: ask.question,
    options: ask.options,
    blocking: ask.blocking,
  })
  return { ok: true, ask, parentId: m.parentId }
}

export interface AnswerAskInput {
  answer?: string
  deny?: boolean
  reason?: string
  by?: 'parent' | 'user'
}

export type AnswerAskResult =
  | { ok: true; mission: Mission; ask: MissionAsk; woke: boolean }
  | { ok: false; error: string }

/** 回答子任务的提问：记录答案、唤醒等待中的子任务（调用方负责校验父任务身份） */
export function answerAsk(missionId: string, input: AnswerAskInput): AnswerAskResult {
  const m = loadMission(missionId)
  if (!m) return { ok: false, error: '任务不存在' }
  if (!m.ask) return { ok: false, error: '该任务没有待回答的提问' }
  if (m.ask.answeredAt) return { ok: false, error: `提问 ${m.ask.id} 已经回答过` }
  const deny = input.deny === true
  const reason = String(input.reason || '').trim()
  const answer = String(input.answer || '').trim() || reason
  if (!answer) return { ok: false, error: 'answer 必填（拒绝时请给出原因与替代做法）' }
  const now = new Date().toISOString()
  const by = input.by === 'user' ? 'user' : 'parent'
  m.ask.answer = answer.slice(0, 2000)
  m.ask.answeredAt = now
  m.ask.answeredBy = by
  if (deny) m.ask.denied = true
  if (reason) m.ask.reason = reason.slice(0, 1000)
  m.notepad = {
    ...m.notepad,
    last_parent_answer: `${deny ? '【拒绝】' : '【回答】'}${m.ask.answer}${reason && reason !== answer ? `（原因：${reason}）` : ''}`,
    last_parent_answer_at: now,
  }
  let woke = false
  if (m.status === 'waiting') {
    m.status = 'active'
    m.pausedReason = undefined
    m.nextRunAt = now
    woke = true
    appendEvent(missionId, {
      type: 'status',
      status: 'active',
      reason: `上级已回答提问（${m.ask.id}），恢复执行`,
    })
  }
  saveMission(m)
  const ev = {
    type: 'ask' as const,
    action: 'answered',
    id: m.ask.id,
    answer: m.ask.answer,
    denied: deny,
    reason: reason || '',
    by,
  }
  appendEvent(missionId, ev)
  if (m.parentId) appendEvent(m.parentId, { ...ev, childId: missionId, title: m.title })
  return { ok: true, mission: m, ask: m.ask, woke }
}

// ===== 决策门（decision gate） =====

export interface GateCreateInput {
  question: string
  options?: string[]
  createdBy?: string
  gateId?: string
}

export type GateCreateResult =
  | { ok: true; gate: DecisionGate }
  | { ok: false; error: string }

/** 创建决策门（阻塞任务直到被裁决） */
export function createDecisionGate(missionId: string, input: GateCreateInput): GateCreateResult {
  const m = loadMission(missionId)
  if (!m) return { ok: false, error: '任务不存在' }
  const question = String(input.question || '').trim()
  if (!question) return { ok: false, error: 'question 必填' }
  const gates = m.decisionGates || []
  if (gates.length >= MAX_DECISION_GATES) {
    return { ok: false, error: `决策门数量已达上限 ${MAX_DECISION_GATES}` }
  }
  const gate: DecisionGate = {
    id: input.gateId || newId('gate'),
    question: question.slice(0, 1000),
    options: cleanOptions(input.options),
    createdAt: new Date().toISOString(),
    createdBy: String(input.createdBy || missionId),
    status: 'open',
  }
  m.decisionGates = [...gates, gate]
  saveMission(m)
  appendEvent(missionId, {
    type: 'decision',
    action: 'created',
    gateId: gate.id,
    question: gate.question,
    options: gate.options,
    createdBy: gate.createdBy,
  })
  return { ok: true, gate }
}

export interface GateResolveInput {
  reason?: string
  by?: string
}

export type GateResolveResult =
  | { ok: true; gate: DecisionGate; mission: Mission; woke: boolean; duplicate?: boolean }
  | { ok: false; conflict?: boolean; error: string; gate?: DecisionGate }

/**
 * 裁决决策门：首个裁决生效；重复同一答案幂等成功；不同答案返回 conflict（answer_conflict）。
 * 仅记录裁决；若任务因此不再被任何决策门阻塞且处于 waiting/needs_user，则唤醒继续（见 wakeAfterGateResolved）。
 */
export function resolveDecisionGate(
  missionId: string,
  gateId: string,
  resolution: string,
  opts: GateResolveInput = {}
): GateResolveResult {
  const m = loadMission(missionId)
  if (!m) return { ok: false, error: '任务不存在' }
  const gate = (m.decisionGates || []).find((g) => g.id === gateId)
  if (!gate) return { ok: false, error: `决策门不存在：${gateId}` }
  const res = String(resolution || '').trim()
  if (!res) return { ok: false, error: 'resolution 必填' }
  if (gate.status === 'resolved') {
    if (gate.resolution === res) {
      return { ok: true, gate, mission: m, woke: false, duplicate: true }
    }
    return {
      ok: false,
      conflict: true,
      error: `answer_conflict: 决策门 ${gateId} 已裁决为「${gate.resolution}」，不能改成「${res}」`,
      gate,
    }
  }
  const now = new Date().toISOString()
  gate.status = 'resolved'
  gate.resolution = res.slice(0, 2000)
  gate.resolvedAt = now
  gate.resolvedBy = String(opts.by || '')
  if (opts.reason && opts.reason.trim()) gate.reason = opts.reason.trim().slice(0, 1000)
  saveMission(m)
  appendEvent(missionId, {
    type: 'decision',
    action: 'resolved',
    gateId,
    resolution: gate.resolution,
    reason: gate.reason || '',
    by: gate.resolvedBy,
  })
  return { ok: true, gate, mission: m, woke: false }
}

/** 裁决后若任务不再被决策门阻塞且处于 waiting/needs_user → 恢复 active 立即续跑 */
export function wakeAfterGateResolved(mission: Mission, resolution: string, by?: string): boolean {
  const remaining = openDecisionGates(mission)
  if (remaining.length) return false
  if (mission.status === 'waiting') {
    mission.status = 'active'
    mission.pausedReason = undefined
    mission.nextRunAt = new Date().toISOString()
    saveMission(mission)
    appendEvent(mission.id, { type: 'status', status: 'active', reason: `决策门已裁决（${resolution}），恢复执行` })
    return true
  }
  if (mission.status === 'needs_user' && mission.escalation && !mission.escalation.resolvedAt) {
    mission.escalation.answer = resolution
    mission.escalation.resolvedAt = new Date().toISOString()
    appendEvent(mission.id, {
      type: 'escalation',
      action: 'resolved',
      id: mission.escalation.id,
      answer: resolution,
      by: by || '',
    })
    mission.status = 'active'
    mission.pausedReason = undefined
    mission.nextRunAt = new Date().toISOString()
    saveMission(mission)
    appendEvent(mission.id, { type: 'status', status: 'active', reason: `决策门已裁决（${resolution}），恢复执行` })
    return true
  }
  return false
}

/** 便捷组合：裁决 + 必要时唤醒，供工具/路由复用 */
export function resolveGateAndWake(
  missionId: string,
  gateId: string,
  resolution: string,
  opts: GateResolveInput = {}
): GateResolveResult {
  const r = resolveDecisionGate(missionId, gateId, resolution, opts)
  if (!r.ok) return r
  const woke = wakeAfterGateResolved(r.mission, resolution, opts.by)
  return { ...r, woke }
}

// ===== 提示词块 =====

/** 父任务提示：列出子任务待回答的提问 */
export function formatPendingAsksForParent(children: Mission[]): string {
  const waiting = children.filter((c) => c.ask && !c.ask.answeredAt)
  if (!waiting.length) return ''
  const lines = waiting.map((c) => {
    const opts = c.ask!.options.length ? `\n   选项：${c.ask!.options.join(' / ')}` : ''
    return `- 子任务「${c.title}」（${c.id}）问：${c.ask!.question}${opts}`
  })
  return [
    '## 子 Agent 待你回答的问题',
    '用 mission_answer 工具回答（child_id + answer；不同意可 deny=true 并给 reason 说明替代做法）。回答后子任务会继续执行：',
    ...lines,
  ].join('\n')
}

/** 子任务提示：父任务/用户的回答（注入本轮） */
export function formatParentAnswerForPrompt(m: Mission): string {
  const ans = m.notepad?.last_parent_answer
  if (!ans) return ''
  const at = m.notepad?.last_parent_answer_at || ''
  return [
    '## 上级对你上一个问题的回答',
    `${ans}${at ? `（${at}）` : ''}`,
    '请根据这个回答继续推进目标。',
  ].join('\n')
}

/** 任务提示：未裁决的决策门 */
export function formatOpenGatesForPrompt(m: Mission): string {
  const open = openDecisionGates(m)
  if (!open.length) return ''
  const lines = open.map((g) => {
    const opts = g.options.length ? `（可选：${g.options.join(' / ')}）` : ''
    return `- ${g.id}：${g.question}${opts}`
  })
  return [
    '## 尚未裁决的决策门（会阻塞任务）',
    ...lines,
    '子任务可请父任务裁决；根任务的决策门会交由用户回答。裁决后任务自动继续。',
  ].join('\n')
}
