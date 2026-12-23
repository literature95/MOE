// Layer 8 子 Agent（见 TURN-BASED-LOOP.md §13）：前台递归调用 runTurn，sidechain 以 agent_start/agent_end 包裹记录
// 阶段 1：model/name 参数 + run_in_background 后台化（并发上限 3，立即返回 agent_id）
// T2.4：子代理走统一 runForkedAgent 底座——工具集全量透传不裁剪（cache-safe），
// 类型白名单 + mcp-* 隐藏 + 危险命令/越界 改为运行时拒绝（beforeToolCall）
import type { AgentEvent, AgentLoopConfig, ToolDef, TurnMessage } from '../types'
import { runForkedAgent } from '../forked-agent'
import { runNotaEmit } from '../hooks/nota'
import {
  EXPERT_AGENT_PREFIX,
  expertLaunchSpecFor,
  formatExpertCatalog,
  listExpertLaunchSpecs,
  type ExpertLaunchSpec,
} from '../experts/launch'
import { recordExpertUsage } from '../experts/training'

export const AGENT_TOOL_NAME = 'agent'
const MAX_BG_AGENTS = 3

export interface BgAgentRecord {
  id: string
  type: string
  name?: string
  status: 'running' | 'done' | 'error'
  startedAt: number
  finishedAt?: number
  result?: string
}

// 后台 agent 管理器（agent_get_status/agent_cancel 等阶段 3 工具消费）
const bgAgents = new Map<string, BgAgentRecord>()

export function listBgAgents(): BgAgentRecord[] {
  return [...bgAgents.values()]
}

export function getBgAgent(id: string): BgAgentRecord | undefined {
  return bgAgents.get(id)
}

export function cancelBgAgent(id: string): boolean {
  const rec = bgAgents.get(id)
  if (!rec || rec.status !== 'running') return false
  rec.status = 'error'
  rec.finishedAt = Date.now()
  rec.result = '[agent cancelled]'
  return true
}

function newBgId(): string {
  return `agent-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
}

export interface SubAgentDef {
  name: string
  description: string
  tools: string[] | 'all'
  systemPrompt: string
}

// §13.2 内置子 agent（v1 三个）
export const SUBAGENT_TYPES: Record<string, SubAgentDef> = {
  explore: {
    name: 'explore',
    description: '代码库探索（只读）',
    tools: ['read_file', 'grep', 'glob', 'git_status', 'git_diff', 'git_log'],
    systemPrompt:
      'You are an explore agent. Thoroughly explore the codebase using read_file, grep and glob only. ' +
      'Identify relevant files, patterns and architectural approaches. ' +
      'Return a concise summary of key findings with concrete file paths and line numbers.',
  },
  verification: {
    name: 'verification',
    description: '变更后验证',
    tools: 'all',
    systemPrompt:
      'You are a verification agent. Verify the recent changes by running tests and inspecting files. ' +
      'Report pass/fail results with concrete evidence.',
  },
  'general-purpose': {
    name: 'general-purpose',
    description: '通用子任务',
    tools: 'all',
    systemPrompt:
      'You are a general-purpose subagent. Complete the assigned subtask independently and return key conclusions.',
  },
}

export interface AgentToolOptions {
  llm: {
    provider: string
    base_url?: string
    api_key?: string
    model: string
    temperature?: number
    max_tokens?: number
  }
  /** 父工具集（不含 agent 工具本身，避免无限递归） */
  tools: ToolDef[]
  workspace?: string
  maxTurns?: number
  /** §12.3 上下文压缩透传：子代理长循环复用父 compactor（循环顶部挂载点在 agent.ts §②） */
  maybeCompact?: AgentLoopConfig['maybeCompact']
  contextWindow?: number
}

// T2.4 子循环权限由 runForkedAgent 内置 fail-closed 钩子承担（危险命令/越界/白名单/前缀拒绝）
// 信任边界：父级工具已过 Layer 5 权限，子循环内其余放行（§13 说明）

export function createAgentTool(opts: AgentToolOptions): ToolDef {
  // 专家目录：每位已内化专家都可通过 expert:<id> 作为独立子智能体被加载派发
  const expertCatalog = formatExpertCatalog(listExpertLaunchSpecs())
  return {
    name: AGENT_TOOL_NAME,
    description:
      'Delegates a subtask to a subagent that runs independently. Built-in types: explore (read-only codebase exploration), ' +
      'verification (verify changes), general-purpose (generic subtask). ' +
      'Load an internalized expert as a subagent: subagent_type="expert" with expert_id, or subagent_type="expert:<id>"; ' +
      'the expert handbook is injected as its system prompt and its allowedTools restrict the toolset. Returns key conclusions.\n' +
      `Available experts:\n${expertCatalog}`,
    parameters: {
      type: 'object',
      properties: {
        description: { type: 'string', description: 'Subtasks summary (brief context, no prompt)' },
        prompt: { type: 'string', description: 'Full instructions for the subagent' },
        subagent_type: {
          type: 'string',
          description:
            'explore | verification | general-purpose | expert | expert:<id>（加载已内化专家作为独立子智能体）',
        },
        expert_id: {
          type: 'string',
          description: '专家 id（subagent_type=expert 时必填；也可直接用 subagent_type=expert:<id>）',
        },
        model: { type: 'string', description: '覆盖默认模型(可选)' },
        name: { type: 'string', description: '子任务显示名(可选,记录用)' },
        run_in_background: {
          type: 'boolean',
          description: '后台运行不阻塞主循环,立即返回 agent_id(并发上限 3)',
          default: false,
        },
      },
      required: ['description', 'prompt', 'subagent_type'],
    },
    concurrent: false,
    truncate: 'tail',
    invoke: async (args, signal, onPartial) => {
      const rawType = String(args.subagent_type || 'general-purpose')
      let def: SubAgentDef | undefined
      let spec: ExpertLaunchSpec | null = null
      if (rawType === 'expert' || rawType.startsWith(EXPERT_AGENT_PREFIX)) {
        // 加载专家：subagent_type=expert + expert_id，或 subagent_type=expert:<id>
        const expertId = rawType.startsWith(EXPERT_AGENT_PREFIX)
          ? rawType.slice(EXPERT_AGENT_PREFIX.length)
          : String(args.expert_id || '').trim()
        if (!expertId) {
          return 'Error: subagent_type=expert 需要 expert_id（或直接使用 subagent_type=expert:<id>）'
        }
        spec = expertLaunchSpecFor(expertId)
        if (!spec) {
          const avail = listExpertLaunchSpecs().map((s) => s.id).join(', ') || '(无)'
          return `Unknown expert: ${expertId}. Available: ${avail}`
        }
        def = {
          name: spec.agentType,
          description: spec.description,
          tools: spec.allowedTools.length ? spec.allowedTools : 'all',
          systemPrompt: spec.systemPrompt,
        }
      } else {
        def = SUBAGENT_TYPES[rawType]
      }
      if (!def) {
        return `Unknown subagent_type: ${args.subagent_type}. Use: explore, verification, general-purpose, expert (with expert_id) or expert:<id>`
      }
      // T2.4 cache-safe：父工具集全量透传（不裁剪 schema），类型白名单/mcp 隐藏运行时拒绝
      const allowedToolNames = def.tools === 'all' ? undefined : def.tools
      const messages: TurnMessage[] = [{ role: 'user', content: String(args.prompt || '') }]
      const transcript: AgentEvent[] = []
      const model = args.model ? String(args.model) : spec?.model || opts.llm.model
      const emit = (event: AgentEvent): void => {
        transcript.push(event)
        // 子 agent token 实时转发给父循环（tool_update 流式展示）
        if (event.type === 'message_update' && event.message && event.message.content) {
          onPartial?.(event.message.content)
        }
      }
      const forkedOpts = {
        systemPrompt: def.systemPrompt,
        llm: { ...opts.llm, model },
        tools: opts.tools,
        allowedToolNames,
        excludedToolPrefixes: ['mcp-'],
        workspace: opts.workspace,
        maxTurns: opts.maxTurns ?? 200,
        maybeCompact: opts.maybeCompact,
        contextWindow: opts.contextWindow,
        onEvent: emit,
      }
      // 训练层：专家作为子代理被派发时记录本次使用（输入/输出/结果）
      const recordExpertUse = (outcome: 'success' | 'fail', out: string): void => {
        if (!spec) return
        try {
          recordExpertUsage(spec.id, {
            source: 'agent',
            outcome,
            input: String(args.prompt || ''),
            output: out,
          })
        } catch (_e) {
          /* 忽略记录失败 */
        }
      }

      // ===== 后台模式：立即返回 agent_id =====
      if (args.run_in_background === true) {
        if (bgAgents.size >= MAX_BG_AGENTS) {
          return `too many background agents (max ${MAX_BG_AGENTS}): ${[...bgAgents.values()]
            .filter((b) => b.status === 'running')
            .map((b) => b.id)
            .join(', ')}`
        }
        const id = newBgId()
        const rec: BgAgentRecord = {
          id,
          type: def.name,
          name: args.name ? String(args.name) : undefined,
          status: 'running',
          startedAt: Date.now(),
        }
        bgAgents.set(id, rec)
        const bgSignal = new AbortController().signal
        const subCtx = { sessionId: undefined, subagent_type: def.name, agent_id: id }
        void (async () => {
          try {
            await runNotaEmit('subagent_start', subCtx)
            const newMessages = await runForkedAgent(forkedOpts, String(args.prompt || ''), bgSignal)
            rec.result = formatSubAgentResult(def.name, newMessages, transcript)
            rec.status = 'done'
            recordExpertUse('success', rec.result)
            await runNotaEmit('subagent_end', { ...subCtx, ok: true })
          } catch (e) {
            rec.result = `Subagent failed: ${(e as Error).message}`
            rec.status = 'error'
            recordExpertUse('fail', rec.result)
            await runNotaEmit('subagent_end', { ...subCtx, ok: false })
          }
          rec.finishedAt = Date.now()
        })()
        return `[background agent started] id=${id} type=${def.name}${rec.name ? ` name=${rec.name}` : ''}\n(status via agent_get_status in a later phase; concurrent max ${MAX_BG_AGENTS})`
      }

      try {
        // Nota：子代理启动触点（emit 通知，失败隔离）
        await runNotaEmit('subagent_start', {
          subagent_type: def.name,
          prompt: String(args.prompt || ''),
          name: args.name ? String(args.name) : undefined,
        })
        // runForkedAgent 内部 runTurn [...config.messages] 拷贝，必须用返回值取会话增量，
        // 否则闭包里的 messages 永远只有初始 prompt，结论回传为空（§13.1）
        const newMessages = await runForkedAgent(forkedOpts, String(args.prompt || ''), signal || new AbortController().signal)
        const result = formatSubAgentResult(def.name, newMessages, transcript)
        recordExpertUse('success', result)
        await runNotaEmit('subagent_end', { subagent_type: def.name, ok: true })
        return result
      } catch (e) {
        transcript.push({
          type: 'agent_end',
          messages,
        } as AgentEvent)
        recordExpertUse('fail', (e as Error).message)
        await runNotaEmit('subagent_end', { subagent_type: def.name, ok: false })
        const err = e as Error
        return `Subagent failed: ${err.message}`
      }
    },
  }
}

export const agentGetStatusTool: ToolDef = {
  name: 'agent_get_status',
  description: '查看后台 agent 状态(running/done/error)与结果。只读。',
  parameters: {
    type: 'object',
    properties: {
      agent_id: { type: 'string', description: '后台 agent id(agent run_in_background 返回)' },
    },
    required: ['agent_id'],
  },
  category: 'agent',
  planSafe: true,
  concurrent: true,
  truncate: 'head',
  invoke(args) {
    const id = String(args.agent_id || '')
    const rec = getBgAgent(id)
    if (!rec) return `agent not found: ${id}`
    return JSON.stringify(
      {
        id: rec.id,
        type: rec.type,
        name: rec.name,
        status: rec.status,
        startedAt: rec.startedAt,
        finishedAt: rec.finishedAt ?? null,
        result: rec.result ?? null,
      },
      null,
      2
    )
  },
}

export const agentCancelTool: ToolDef = {
  name: 'agent_cancel',
  description: '取消运行中的后台 agent。需用户批准。',
  parameters: {
    type: 'object',
    properties: {
      agent_id: { type: 'string', description: '后台 agent id' },
    },
    required: ['agent_id'],
  },
  category: 'agent',
  truncate: 'none',
  invoke(args) {
    const id = String(args.agent_id || '')
    if (!cancelBgAgent(id)) return `agent not found or not running: ${id}`
    return `[agent cancelled] ${id}`
  },
}

// sidechain 记录：摘要 + 关键结论 + 执行记录，agent_start/agent_end 包裹（§13.1）
function formatSubAgentResult(type: string, messages: TurnMessage[], transcript: AgentEvent[]): string {
  const last = messages[messages.length - 1]
  const finalContent = last && last.role === 'assistant' ? String(last.content || '') : ''
  const turnCount = transcript.filter((e) => e.type === 'turn_end').length
  const toolEntries = transcript.filter((e) => e.type === 'tool_execution_end')
  const conclusion = finalContent.length > 4000 ? finalContent.slice(0, 4000) + '\n...[truncated]' : finalContent
  const execLines = toolEntries
    .map((e) => {
      const ev = e as { toolCallId?: string; toolName?: string; isError?: boolean }
      return `- ${ev.toolName || 'tool'}: ${ev.isError ? 'FAIL' : 'ok'}`
    })
    .join('\n')
  return (
    `[agent_start] subagent_type=${type}\n` +
    `## Key conclusions\n${conclusion}\n` +
    `## Execution record (${toolEntries.length} tool calls, ${turnCount} turns)\n${execLines || '(none)'}\n` +
    `[agent_end]`
  )
}
