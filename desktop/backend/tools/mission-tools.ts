// 任务相关工具：mission_create（对话里开任务）/ mission_update（追加验收项、游标、交付物）/ resource_request（升级给人）
// 任务运行中 mission_create 被 runner 过滤掉（防失控嵌套）；mission_update / resource_request 依赖当前任务上下文
import { randomUUID } from 'crypto'
import type { ToolDef } from './workspace'
import { getCurrentMissionId } from '../missions/context'
import { appendEvent, createMission, loadMission, missionId, saveMission } from '../missions/store'
import { recordManualMilestone } from '../missions/milestones'
import { createSubtaskWorkspace } from '../missions/subtasks'
import { MAX_NOTEPAD_TOTAL_CHARS, MAX_NOTEPAD_VALUE_CHARS, type Escalation } from '../missions/types'

function requireMissionId(): string {
  const id = getCurrentMissionId()
  if (!id) throw new Error('该工具只能在任务（mission）运行中使用')
  return id
}

export const missionCreateTool: ToolDef = {
  name: 'mission_create',
  description:
    '创建一个自治任务（专家只给一个目标 + 验收结果，之后会自动多轮/定时推进直到达成）。' +
    '参数：objective（一句话目标，必填）、title、expert_id、verification（怎么算达成）、gates（验收命令数组，退出码 0 通过）、' +
    'schedule（once=一次做到完 / self-paced=自定步调 / interval+cron 定时）、max_turns、workspace、permission_tier。',
  parameters: {
    type: 'object',
    properties: {
      objective: { type: 'string', description: '一句话目标' },
      title: { type: 'string', description: '任务标题（缺省取目标前 40 字）' },
      expert_id: { type: 'string', description: '专家 id（可选）' },
      verification: { type: 'string', description: '验收方式说明' },
      gates: { type: 'array', items: { type: 'string' }, description: '验收命令列表（退出码 0 通过）' },
      schedule: {
        type: 'string',
        enum: ['once', 'self-paced', 'interval', 'cron'],
        description: '调度类型（默认 once：持续做到验收通过）',
      },
      every_ms: { type: 'number', description: 'interval 间隔毫秒' },
      cron: { type: 'string', description: 'cron 5 段表达式' },
      max_turns: { type: 'number', description: '最大续跑轮数（默认 100）' },
      workspace: { type: 'string', description: '工作区绝对路径（缺省沿用当前工作区）' },
      permission_tier: { type: 'string', enum: ['readonly', 'workspace', 'full'] },
    },
    required: ['objective'],
  },
  category: 'mission',
  checkPermissions: () => 'ask',
  async invoke(args) {
    const objective = String(args.objective || '').trim()
    if (!objective) return 'Error: objective 必填'
    const gates = Array.isArray(args.gates)
      ? args.gates.map((g, i) => ({ id: `g${i + 1}`, command: String(g) })).filter((g) => g.command.trim())
      : []
    const kind = String(args.schedule || 'once')
    const schedule =
      kind === 'interval'
        ? { kind: 'interval', everyMs: Number(args.every_ms) || 3_600_000 }
        : kind === 'cron'
          ? { kind: 'cron', cron: String(args.cron || '0 9 * * *') }
          : kind === 'self-paced'
            ? { kind: 'self-paced' }
            : { kind: 'once' }
    const m = createMission({
      objective,
      title: args.title ? String(args.title) : undefined,
      expertId: args.expert_id ? String(args.expert_id) : undefined,
      acceptance: {
        outcome: objective,
        verification: String(args.verification || ''),
        gates,
      },
      schedule,
      budget: { maxTurns: Number(args.max_turns) || 100 },
      workspace: args.workspace ? String(args.workspace) : undefined,
      permissionTier: args.permission_tier ? String(args.permission_tier) : undefined,
    })
    return `已创建任务 ${m.id}（${m.title}），状态 ${m.status}，${m.acceptance.gates.length} 条验收命令。它会自动开始运行。`
  },
}

export const missionUpdateTool: ToolDef = {
  name: 'mission_update',
  description:
    '更新当前任务：action=add_subgoal（追加验收项，text 必填）、set_notepad（写跨轮游标/状态，key+value）、' +
    'add_artifact（登记交付物绝对路径，path 必填）、update_acceptance（改验收说明，verification/constraints/boundaries/stop_when）、' +
    'add_milestone（记录关键里程碑到时间线，label 必填，stage 可选，如「第一个读者」「第一次赚到钱」「开始发布」）。',
  parameters: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['add_subgoal', 'set_notepad', 'add_artifact', 'update_acceptance', 'add_milestone'],
      },
      text: { type: 'string' },
      key: { type: 'string' },
      value: { type: 'string' },
      path: { type: 'string' },
      label: { type: 'string', description: 'add_milestone 时的里程碑名称' },
      stage: { type: 'string', description: 'add_milestone 时的阶段（如 创作/发布/收入）' },
      verification: { type: 'string' },
      constraints: { type: 'string' },
      boundaries: { type: 'string' },
      stop_when: { type: 'string' },
    },
    required: ['action'],
  },
  category: 'mission',
  checkPermissions: () => 'allow',
  async invoke(args) {
    const id = requireMissionId()
    const m = loadMission(id)
    if (!m) return 'Error: 任务不存在'
    const action = String(args.action || '')
    if (action === 'add_subgoal') {
      const text = String(args.text || '').trim()
      if (!text) return 'Error: text 必填'
      if (!m.subgoals.includes(text)) m.subgoals.push(text)
      saveMission(m)
      appendEvent(id, { type: 'status', status: m.status, reason: `subgoal added: ${text}` })
      return `已追加验收项（共 ${m.subgoals.length} 条）`
    }
    if (action === 'set_notepad') {
      const key = String(args.key || '').trim()
      if (!key) return 'Error: key 必填'
      const value = String(args.value ?? '').slice(0, MAX_NOTEPAD_VALUE_CHARS)
      const next = { ...m.notepad, [key]: value }
      let total = 0
      for (const v of Object.values(next)) total += v.length
      if (total > MAX_NOTEPAD_TOTAL_CHARS) return `Error: notepad 总量超过 ${MAX_NOTEPAD_TOTAL_CHARS} 字符`
      m.notepad = next
      saveMission(m)
      return `已写入 notepad.${key}`
    }
    if (action === 'add_artifact') {
      const p = String(args.path || '').trim()
      if (!p) return 'Error: path 必填'
      if (!m.artifacts.includes(p)) m.artifacts.push(p)
      saveMission(m)
      appendEvent(id, { type: 'artifact', path: p })
      return `已登记交付物（共 ${m.artifacts.length} 个）`
    }
    if (action === 'add_milestone') {
      const label = String(args.label || '').trim()
      if (!label) return 'Error: label 必填'
      const stage = String(args.stage || '').trim() || undefined
      const added = recordManualMilestone(m, label, stage)
      return added ? `已记录里程碑：${label}` : `里程碑「${label}」已存在，未重复记录`
    }
    if (action === 'update_acceptance') {
      const a = m.acceptance
      if (typeof args.verification === 'string' && args.verification.trim()) a.verification = args.verification.trim()
      if (typeof args.constraints === 'string') a.constraints = args.constraints.trim() || undefined
      if (typeof args.boundaries === 'string') a.boundaries = args.boundaries.trim() || undefined
      if (typeof args.stop_when === 'string') a.stopWhen = args.stop_when.trim() || undefined
      saveMission(m)
      return '已更新验收说明'
    }
    return `Error: 未知 action ${action}`
  },
}

export const missionSpawnTool: ToolDef = {
  name: 'mission_spawn',
  description:
    '把当前目标拆成多个可并行的子任务，交给子 Agent 执行：每个子任务是一个独立任务（有自己的验收/轮次/工作区，' +
    '父工作区为 git 仓库时自动建独立 git worktree 与分支），会与其他子任务并行推进；全部完成后父任务会被唤醒汇总。' +
    '参数：subtasks（数组，每项 { objective（必填）, title?, verification?, gates?（验收命令数组）}）、expert_id（可选，默认继承父任务专家）。',
  parameters: {
    type: 'object',
    properties: {
      subtasks: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            objective: { type: 'string', description: '子任务目标' },
            title: { type: 'string', description: '子任务标题' },
            verification: { type: 'string', description: '验收方式' },
            gates: { type: 'array', items: { type: 'string' }, description: '验收命令（退出码 0 通过）' },
          },
          required: ['objective'],
        },
      },
      expert_id: { type: 'string', description: '子任务专家 id（可选，默认继承父任务）' },
    },
    required: ['subtasks'],
  },
  category: 'mission',
  checkPermissions: () => 'allow',
  async invoke(args) {
    const parentId = requireMissionId()
    const parent = loadMission(parentId)
    if (!parent) return 'Error: 当前任务不存在'
    if (parent.parentId) return 'Error: 子任务不能再派生（最多两层）'
    const raw = Array.isArray(args.subtasks) ? args.subtasks : []
    const items = raw
      .map((x) =>
        x && typeof x === 'object' ? (x as Record<string, unknown>) : { objective: String(x ?? '') }
      )
      .map((o) => ({
        objective: String(o.objective || '').trim(),
        title: String(o.title || '').trim(),
        verification: String(o.verification || '').trim(),
        gates: Array.isArray(o.gates)
          ? o.gates.map((g) => String(g)).filter((g) => g.trim())
          : [],
      }))
      .filter((o) => o.objective)
    if (!items.length) return 'Error: subtasks 至少需要一个带 objective 的子任务'
    if (items.length > 8) return 'Error: 单次最多派生 8 个子任务'
    const lines: string[] = []
    for (const it of items) {
      const childId = missionId()
      const ws = createSubtaskWorkspace(parent.workspace, parent.id, childId)
      const child = createMission({
        id: childId,
        objective: it.objective,
        title: it.title || it.objective.slice(0, 40),
        expertId: args.expert_id ? String(args.expert_id) : parent.expertId,
        acceptance: {
          outcome: it.objective,
          verification: it.verification || '由判定器确认子目标达成',
          gates: it.gates.map((g, i) => ({ id: `g${i + 1}`, command: g })),
        },
        schedule: { kind: 'once' },
        budget: parent.budget,
        workspace: ws.workspace || undefined,
        llm: parent.llm,
        permissionTier: parent.permissionTier,
        parentId: parent.id,
      })
      if (ws.branch) {
        child.notepad = { ...child.notepad, worktree_branch: ws.branch }
        saveMission(child)
      }
      appendEvent(parent.id, {
        type: 'spawn',
        childId: child.id,
        title: child.title,
        workspace: child.workspace || '',
        branch: ws.branch || '',
        isolated: ws.isolated,
      })
      lines.push(
        `- ${child.title}（${child.id}）· 工作区 ${child.workspace || '（共享）'}${ws.branch ? ` · 分支 ${ws.branch}` : ''}${ws.isolated ? '' : '（非 git 工作区，共享父目录）'}`
      )
    }
    return `已派生 ${lines.length} 个并行子 Agent（各自独立任务，完成后会自动唤醒你汇总）：\n${lines.join('\n')}`
  },
}

export const resourceRequestTool: ToolDef = {
  name: 'resource_request',
  description:
    '当确实缺少只有人才能提供的东西（账号/密钥/付费/真人操作/必须在两个方案间做决定）时，向用户发起一条最小打扰的请求：' +
    '写清 question（一句话要什么）、tried（已试过什么，字符串数组）、steps（用户只需做的最小步骤，字符串数组）、' +
    'kind（credential/decision/payment/human_action/blocked）、blocking（true=暂停任务等待；false=挂起继续走别的路径）。',
  parameters: {
    type: 'object',
    properties: {
      question: { type: 'string', description: '一句话说清要什么' },
      kind: { type: 'string', enum: ['credential', 'decision', 'payment', 'human_action', 'blocked'] },
      tried: { type: 'array', items: { type: 'string' }, description: '已经试过什么' },
      steps: { type: 'array', items: { type: 'string' }, description: '用户要做的最小步骤' },
      blocking: { type: 'boolean', description: '是否阻塞任务（默认 true）' },
    },
    required: ['question'],
  },
  category: 'mission',
  checkPermissions: () => 'allow',
  async invoke(args) {
    const id = requireMissionId()
    const m = loadMission(id)
    if (!m) return 'Error: 任务不存在'
    const question = String(args.question || '').trim()
    if (!question) return 'Error: question 必填'
    const esc: Escalation = {
      id: `esc-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`,
      kind: (['credential', 'decision', 'payment', 'human_action', 'blocked'].includes(String(args.kind))
        ? String(args.kind)
        : 'blocked') as Escalation['kind'],
      question,
      tried: Array.isArray(args.tried) ? args.tried.map(String) : [],
      steps: Array.isArray(args.steps) ? args.steps.map(String) : [],
      blocking: args.blocking !== false,
      createdAt: new Date().toISOString(),
    }
    m.escalation = esc
    saveMission(m)
    appendEvent(id, { type: 'escalation', ...esc })
    return esc.blocking
      ? `已记录并向用户发出请求（阻塞中）：${question}。任务将在用户回复后继续。`
      : `已记录请求（不阻塞）：${question}。请继续走其他可行路径。`
  },
}

export const MISSION_TOOLS: ToolDef[] = [
  missionCreateTool,
  missionUpdateTool,
  missionSpawnTool,
  resourceRequestTool,
]
