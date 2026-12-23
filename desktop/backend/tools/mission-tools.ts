// 任务相关工具：
// - mission_create（对话里开任务）
// - mission_update（追加验收项、游标、交付物、里程碑、记忆、触发规则）
// - mission_spawn（拆成并行子 Agent）
// - mission_report（子 Agent 结构化回执）/ mission_ask（子→父提问）/ mission_answer（父→子回答）
// - mission_gate（决策门：创建/裁决）
// - resource_request（升级给人）
// 任务运行中 mission_create 被 runner 过滤掉（防失控嵌套）；其余依赖当前任务上下文。
import { randomUUID } from 'crypto'
import type { ToolDef } from './workspace'
import { getCurrentMissionId } from '../missions/context'
import { appendEvent, createMission, loadMission, missionId, normalizeExpertIds, saveMission } from '../missions/store'
import { recordManualMilestone } from '../missions/milestones'
import { createSubtaskWorkspace } from '../missions/subtasks'
import {
  answerAsk,
  askParent,
  createDecisionGate,
  recordMissionReport,
  resolveGateAndWake,
} from '../missions/coordination'
import { setMemory, undoMemory } from '../missions/memory'
import { resolveLLMFromConfig } from '../missions/llm'
import {
  normalizeTriggers,
  MAX_NOTEPAD_TOTAL_CHARS,
  MAX_NOTEPAD_VALUE_CHARS,
  type Escalation,
  type MissionLLM,
  type MissionTriggerRule,
} from '../missions/types'

function requireMissionId(): string {
  const id = getCurrentMissionId()
  if (!id) throw new Error('该工具只能在任务（mission）运行中使用')
  return id
}

export const missionCreateTool: ToolDef = {
  name: 'mission_create',
  description:
    '创建一个自治任务（专家只给一个目标 + 验收结果，之后会自动多轮/定时推进直到达成）。' +
    '参数：objective（一句话目标，必填）、title、expert_id（单个专家）、expert_ids（多个专家协作）、verification（怎么算达成）、gates（验收命令数组，退出码 0 通过）、' +
    'schedule（once=一次做到完 / self-paced=自定步调 / interval+cron 定时）、max_turns、workspace、permission_tier。',
  parameters: {
    type: 'object',
    properties: {
      objective: { type: 'string', description: '一句话目标' },
      title: { type: 'string', description: '任务标题（缺省取目标前 40 字）' },
      expert_id: { type: 'string', description: '专家 id（可选）' },
      expert_ids: {
        type: 'array',
        items: { type: 'string' },
        description: '多个协作专家 id（可选；与 expert_id 合并去重）',
      },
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
      expertIds: Array.isArray(args.expert_ids)
        ? args.expert_ids.map((x) => String(x)).filter((x) => x.trim())
        : undefined,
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
    '更新当前任务：action=add_subgoal（追加验收项，text 必填）、set_notepad（写跨轮游标/临时状态，key+value）、' +
    'add_artifact（登记交付物绝对路径，path 必填）、update_acceptance（改验收说明，verification/constraints/boundaries/stop_when）、' +
    'add_milestone（记录关键里程碑到时间线，label 必填，stage 可选）、' +
    'set_memory（写长期记忆：key=persona|notes，value 必填；persona=人设与约束，notes=事实/偏好/教训）、undo_memory（撤销上一次记忆整理）、' +
    'add_trigger（加事件触发规则：event 必填，支持 github.* 与 *，source 可选）、remove_trigger（按 event 移除触发规则）。',
  parameters: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: [
          'add_subgoal',
          'set_notepad',
          'add_artifact',
          'update_acceptance',
          'add_milestone',
          'set_memory',
          'undo_memory',
          'add_trigger',
          'remove_trigger',
        ],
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
      event: { type: 'string', description: 'add_trigger / remove_trigger 的事件名（如 github.pull_request.opened、github.check_run.failed、*）' },
      source: { type: 'string', description: '触发规则来源（可选，如 github）' },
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
    if (action === 'set_memory') {
      const key = String(args.key || '').trim()
      if (key !== 'persona' && key !== 'notes') return 'Error: key 只能是 persona 或 notes'
      const value = String(args.value ?? '')
      if (!value.trim()) return 'Error: value 必填'
      const r = setMemory(id, key, value)
      if (!r.ok) return `Error: ${r.error}`
      return `已写入长期记忆 ${key}（${value.length} 字符）`
    }
    if (action === 'undo_memory') {
      const r = undoMemory(id)
      if (!r.ok) return `Error: ${r.error}`
      return '已撤销上一次记忆整理，恢复为整理前的快照'
    }
    if (action === 'add_trigger') {
      const event = String(args.event || args.text || '').trim()
      if (!event) return 'Error: event 必填'
      const rule: MissionTriggerRule = { event }
      const source = String(args.source || '').trim()
      if (source) rule.source = source
      m.triggers = normalizeTriggers([...(m.triggers || []), rule]) || []
      saveMission(m)
      appendEvent(id, { type: 'trigger', action: 'rule_added', event, source: source || '' })
      return `已添加事件触发规则（共 ${m.triggers.length} 条）：${event}${source ? `（来源 ${source}）` : ''}`
    }
    if (action === 'remove_trigger') {
      const event = String(args.event || args.text || '').trim()
      if (!event) return 'Error: event 必填'
      const source = String(args.source || '').trim()
      const before = m.triggers || []
      m.triggers = before.filter(
        (r) => !(r.event === event && (!source || (r.source || '') === source))
      )
      saveMission(m)
      appendEvent(id, { type: 'trigger', action: 'rule_removed', event, source: source || '' })
      return `已移除事件触发规则 ${before.length - m.triggers.length} 条（剩余 ${m.triggers.length} 条）`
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
    '父工作区为 git 仓库时自动建独立 git worktree 与分支，否则复制独立目录副本），会与其他子任务并行推进；全部完成后父任务会被唤醒汇总。' +
    '参数：subtasks（数组，每项 { objective（必填）, title?, verification?, gates?（验收命令数组）, base_ref?（worktree 起点 ref）, model?（覆盖模型）, temperature?（覆盖推理温度）, expert_ids?（该子任务加载的协作专家，缺省继承父任务）}）、' +
    'expert_id / expert_ids（可选，默认继承父任务专家）、base_ref（可选，所有子任务默认起点）。',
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
            base_ref: { type: 'string', description: 'worktree 起点 ref（分支/commit，缺省 HEAD）' },
            model: { type: 'string', description: '覆盖子任务模型（缺省继承父任务/当前配置）' },
            temperature: { type: 'number', description: '覆盖子任务推理温度（0-2，缺省继承）' },
            expert_ids: {
              type: 'array',
              items: { type: 'string' },
              description: '该子任务加载的协作专家 id（缺省继承父任务的 expert_ids）',
            },
          },
          required: ['objective'],
        },
      },
      expert_id: { type: 'string', description: '子任务专家 id（可选，默认继承父任务）' },
      expert_ids: {
        type: 'array',
        items: { type: 'string' },
        description: '子任务协作专家 id 列表（可选，默认继承父任务的 expert_ids）',
      },
      base_ref: { type: 'string', description: '所有子任务默认 worktree 起点 ref（可选）' },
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
        baseRef: String(o.base_ref || args.base_ref || '').trim() || undefined,
        model: String(o.model || '').trim() || undefined,
        temperature:
          typeof o.temperature === 'number' && Number.isFinite(o.temperature)
            ? Math.min(2, Math.max(0, o.temperature))
            : undefined,
        expertIds: Array.isArray(o.expert_ids)
          ? o.expert_ids.map((x) => String(x)).filter((x) => x.trim())
          : undefined,
      }))
      .filter((o) => o.objective)
    if (!items.length) return 'Error: subtasks 至少需要一个带 objective 的子任务'
    if (items.length > 8) return 'Error: 单次最多派生 8 个子任务'
    const baseLLM: MissionLLM | undefined =
      parent.llm ||
      (() => {
        const cfg = resolveLLMFromConfig()
        return cfg
          ? {
              provider: cfg.provider,
              base_url: cfg.base_url,
              api_key: cfg.api_key,
              model: cfg.model,
              temperature: cfg.temperature,
            }
          : undefined
      })()
    const parentExpertIds = normalizeExpertIds(parent.expertIds, parent.expertId)
    const spawnExpertIds = normalizeExpertIds(
      Array.isArray(args.expert_ids) ? args.expert_ids.map((x) => String(x)) : undefined,
      args.expert_id ? String(args.expert_id) : undefined
    )
    const baseExpertIds = spawnExpertIds.length ? spawnExpertIds : parentExpertIds
    const lines: string[] = []
    for (const it of items) {
      const childId = missionId()
      const ws = createSubtaskWorkspace(parent.workspace, parent.id, childId, { baseRef: it.baseRef })
      // 按子任务覆盖模型/推理档：只改 model/temperature，其余继承父任务/当前配置
      let childLLM: MissionLLM | undefined = parent.llm
      if (it.model || it.temperature !== undefined) {
        if (baseLLM) {
          childLLM = {
            ...baseLLM,
            ...(it.model ? { model: it.model } : {}),
            ...(it.temperature !== undefined ? { temperature: it.temperature } : {}),
          }
        } else if (it.model) {
          childLLM = {
            provider: 'openai',
            model: it.model,
            ...(it.temperature !== undefined ? { temperature: it.temperature } : {}),
          }
        }
      }
      const child = createMission({
        id: childId,
        objective: it.objective,
        title: it.title || it.objective.slice(0, 40),
        expertId: (it.expertIds?.length ? it.expertIds : baseExpertIds)[0],
        expertIds: it.expertIds?.length ? it.expertIds : baseExpertIds,
        acceptance: {
          outcome: it.objective,
          verification: it.verification || '由判定器确认子目标达成',
          gates: it.gates.map((g, i) => ({ id: `g${i + 1}`, command: g })),
        },
        schedule: { kind: 'once' },
        budget: parent.budget,
        workspace: ws.workspace || undefined,
        llm: childLLM,
        permissionTier: parent.permissionTier,
        parentId: parent.id,
      })
      const np: Record<string, string> = {
        ...child.notepad,
        worktree_mode: ws.mode,
        worktree_isolated: ws.isolated ? '1' : '0',
      }
      if (ws.branch) np.worktree_branch = ws.branch
      if (ws.baseRef) np.worktree_base_ref = ws.baseRef
      if (parent.workspace) np.worktree_repo = parent.workspace
      if (ws.shared?.length) np.worktree_shared = JSON.stringify(ws.shared)
      if (ws.copied?.length) np.worktree_copied = JSON.stringify(ws.copied)
      if (ws.warning) np.worktree_warning = ws.warning
      child.notepad = np
      saveMission(child)
      appendEvent(parent.id, {
        type: 'spawn',
        childId: child.id,
        title: child.title,
        workspace: child.workspace || '',
        branch: ws.branch || '',
        isolated: ws.isolated,
        mode: ws.mode,
        baseRef: ws.baseRef || '',
        warning: ws.warning || '',
      })
      const modeText =
        ws.mode === 'worktree'
          ? `${ws.branch ? ` · 分支 ${ws.branch}` : ''}${ws.baseRef ? ` · 起点 ${ws.baseRef.slice(0, 8)}` : ''}`
          : ws.mode === 'copy'
            ? ' · 独立副本'
            : '（共享父目录）'
      lines.push(
        `- ${child.title}（${child.id}）· 工作区 ${child.workspace || '（共享）'}${modeText}${child.expertIds?.length ? ` · 专家 ${child.expertIds.length} 位` : ''}${ws.warning ? ` ⚠ ${ws.warning}` : ''}`
      )
    }
    return `已派生 ${lines.length} 个并行子 Agent（各自独立任务，完成后会自动唤醒你汇总）：\n${lines.join('\n')}`
  },
}

export const missionReportTool: ToolDef = {
  name: 'mission_report',
  description:
    '上报结构化回执（worker_done）：子 Agent 每轮结束前必须调用。outcome=succeeded（已完成，或已交付但发现遗留问题——问题写进 summary）' +
    '| failed（无法完成，如缺权限、仓库不可用）；summary 写清「做了什么、发现了什么、还剩什么」；files 列出改动/产出的文件路径（可选）。新回执覆盖旧回执。',
  parameters: {
    type: 'object',
    properties: {
      outcome: { type: 'string', enum: ['succeeded', 'failed'], description: '结果' },
      summary: { type: 'string', description: '简短摘要：做了什么 / 发现了什么 / 还剩什么' },
      files: { type: 'array', items: { type: 'string' }, description: '改动或产出的文件路径' },
    },
    required: ['outcome', 'summary'],
  },
  category: 'mission',
  checkPermissions: () => 'allow',
  async invoke(args) {
    const id = requireMissionId()
    const r = recordMissionReport(id, {
      outcome: String(args.outcome || '') as 'succeeded' | 'failed',
      summary: String(args.summary || ''),
      files: Array.isArray(args.files) ? args.files.map(String) : [],
    })
    if (!r.ok) return `Error: ${r.error}`
    return `已记录回执（${r.report.outcome}）：${r.report.summary.slice(0, 160)}${r.report.files.length ? `；文件 ${r.report.files.length} 个` : ''}`
  },
}

export const missionAskTool: ToolDef = {
  name: 'mission_ask',
  description:
    '子 Agent 向父任务提问（需要父任务决策或补充信息时用，代替向用户提问）：question 必填；options 可选（给出候选答案）；' +
    'blocking 默认 true=本轮结束并等待父任务回答（回答后你会被唤醒）；false=提问后继续做其他工作。只有子任务可用。',
  parameters: {
    type: 'object',
    properties: {
      question: { type: 'string', description: '要问父任务的问题（一句话说清）' },
      options: { type: 'array', items: { type: 'string' }, description: '候选答案（可选）' },
      blocking: { type: 'boolean', description: '是否阻塞等待回答（默认 true）' },
    },
    required: ['question'],
  },
  category: 'mission',
  checkPermissions: () => 'allow',
  async invoke(args) {
    const id = requireMissionId()
    const r = askParent(id, {
      question: String(args.question || ''),
      options: Array.isArray(args.options) ? args.options.map(String) : [],
      blocking: args.blocking !== false,
    })
    if (!r.ok) return `Error: ${r.error}`
    const opts = r.ask.options.length ? `（选项：${r.ask.options.join(' / ')}）` : ''
    return r.ask.blocking
      ? `已向父任务提问（${r.ask.id}）：${r.ask.question}${opts}。本轮结束后等待父任务回答。`
      : `已向父任务提问（${r.ask.id}）：${r.ask.question}${opts}。不阻塞，请继续其他工作。`
  },
}

export const missionAnswerTool: ToolDef = {
  name: 'mission_answer',
  description:
    '父任务回答子 Agent 的提问：child_id 必填（子任务 id）、answer 必填（回答或替代做法）、deny 可选（true=不同意，并给出替代做法）、reason 可选（原因）。' +
    '回答后等待中的子任务会被唤醒继续执行。',
  parameters: {
    type: 'object',
    properties: {
      child_id: { type: 'string', description: '子任务 id' },
      answer: { type: 'string', description: '回答 / 替代做法' },
      deny: { type: 'boolean', description: '是否拒绝该请求' },
      reason: { type: 'string', description: '原因（拒绝时必填，说明替代做法）' },
    },
    required: ['child_id'],
  },
  category: 'mission',
  checkPermissions: () => 'allow',
  async invoke(args) {
    const parentId = requireMissionId()
    const childId = String(args.child_id || '').trim()
    if (!childId) return 'Error: child_id 必填'
    const child = loadMission(childId)
    if (!child) return `Error: 子任务不存在：${childId}`
    if (child.parentId !== parentId) return 'Error: 只能回答自己的子任务的提问'
    const r = answerAsk(childId, {
      answer: String(args.answer || ''),
      deny: args.deny === true,
      reason: String(args.reason || ''),
      by: 'parent',
    })
    if (!r.ok) return `Error: ${r.error}`
    return `已${args.deny === true ? '拒绝' : '回答'}子任务「${child.title}」的提问（${r.ask.id}）${r.woke ? '，子任务已恢复执行' : ''}`
  },
}

export const missionGateTool: ToolDef = {
  name: 'mission_gate',
  description:
    '决策门（阻塞任务直到有明确裁决）：action=create 创建决策门（question 必填、options 可选、child_id 可选=父任务给子任务建门）；' +
    'action=resolve 裁决决策门（gate_id + resolution 必填、reason 可选；父任务裁决子任务的决策门，或裁决自己的）。首个裁决生效，重复不同答案报 answer_conflict。',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['create', 'resolve'] },
      question: { type: 'string', description: 'create：要裁决的问题' },
      options: { type: 'array', items: { type: 'string' }, description: 'create：候选裁决' },
      child_id: { type: 'string', description: '可选：目标子任务 id（缺省为当前任务）' },
      gate_id: { type: 'string', description: 'resolve：决策门 id' },
      resolution: { type: 'string', description: 'resolve：裁决结果' },
      reason: { type: 'string', description: 'resolve：裁决理由（可选）' },
    },
    required: ['action'],
  },
  category: 'mission',
  checkPermissions: () => 'allow',
  async invoke(args) {
    const selfId = requireMissionId()
    const action = String(args.action || '')
    const targetId = String(args.child_id || '').trim() || selfId
    if (targetId !== selfId) {
      const child = loadMission(targetId)
      if (!child) return `Error: 子任务不存在：${targetId}`
      if (child.parentId !== selfId) return 'Error: 只能操作自己的子任务'
    }
    if (action === 'create') {
      const r = createDecisionGate(targetId, {
        question: String(args.question || ''),
        options: Array.isArray(args.options) ? args.options.map(String) : [],
        createdBy: selfId,
      })
      if (!r.ok) return `Error: ${r.error}`
      return `已创建决策门 ${r.gate.id}：${r.gate.question}${r.gate.options.length ? `（可选：${r.gate.options.join(' / ')}）` : ''}。任务会在裁决前阻塞。`
    }
    if (action === 'resolve') {
      const gateId = String(args.gate_id || '').trim()
      const resolution = String(args.resolution || '').trim()
      if (!gateId) return 'Error: gate_id 必填'
      if (!resolution) return 'Error: resolution 必填'
      const r = resolveGateAndWake(targetId, gateId, resolution, {
        reason: String(args.reason || ''),
        by: selfId,
      })
      if (!r.ok) return `Error: ${r.error}`
      return `已裁决决策门 ${gateId}：${resolution}${r.duplicate ? '（重复同一裁决，幂等）' : ''}${r.woke ? '，任务已恢复执行' : ''}`
    }
    return `Error: 未知 action ${action}（只支持 create / resolve）`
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
  missionReportTool,
  missionAskTool,
  missionAnswerTool,
  missionGateTool,
  resourceRequestTool,
]
