// Layer 8 子 Agent（见 TURN-BASED-LOOP.md §13）：前台递归调用 runTurn，sidechain 以 agent_start/agent_end 包裹记录
import type { AgentEvent, AgentLoopConfig, ToolDef, TurnMessage } from '../types'
import { runTurn } from '../agent'
import { isDangerousCommand, hasPathEscape, commandOf } from '../permissions'

export const AGENT_TOOL_NAME = 'agent'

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
    tools: ['read_file', 'grep', 'glob'],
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
}

// 子循环 fail-closed 权限钩子：危险命令/路径越界直接 deny（无弹窗，避免嵌套死锁）
// 信任边界：父级工具已过 Layer 5 权限，子循环内其余放行（§13 说明）
function buildSubAgentHook(workspace?: string) {
  return async (ctx: { toolCall: { id: string; name: string; args: unknown }; messages: unknown[] }) => {
    const args = (ctx.toolCall.args || {}) as Record<string, unknown>
    const command = commandOf(ctx.toolCall.name, args)
    if (command && isDangerousCommand(command)) {
      return { permission: 'deny' as const, reason: 'dangerous command blocked in subagent' }
    }
    if (workspace && hasPathEscape(args, workspace)) {
      return { permission: 'deny' as const, reason: 'path escapes workspace' }
    }
    return undefined
  }
}

export function createAgentTool(opts: AgentToolOptions): ToolDef {
  const subHook = buildSubAgentHook(opts.workspace)
  return {
    name: AGENT_TOOL_NAME,
    description:
      'Delegates a subtask to a subagent that runs independently (explore: read-only codebase exploration; verification: verify changes; general-purpose: generic subtask). Returns key conclusions.',
    parameters: {
      type: 'object',
      properties: {
        description: { type: 'string', description: 'Subtasks summary (brief context, no prompt)' },
        prompt: { type: 'string', description: 'Full instructions for the subagent' },
        subagent_type: { type: 'string', enum: ['explore', 'verification', 'general-purpose'] },
        run_in_background: { type: 'boolean', description: 'Reserved: run in background (v1 runs foreground)' },
      },
      required: ['description', 'prompt', 'subagent_type'],
    },
    concurrent: false,
    truncate: 'tail',
    invoke: async (args, signal, onPartial) => {
      const def = SUBAGENT_TYPES[String(args.subagent_type || 'general-purpose')]
      if (!def) return `Unknown subagent_type: ${args.subagent_type}. Use: explore, verification, general-purpose`
      // §13.1 工具过滤：只暴露定义声明的工具集
      const subTools =
        def.tools === 'all' ? opts.tools : opts.tools.filter((t) => def.tools.includes(t.name))
      const messages: TurnMessage[] = [{ role: 'user', content: String(args.prompt || '') }]
      const transcript: AgentEvent[] = []
      const subConfig: AgentLoopConfig = {
        systemPrompt: def.systemPrompt,
        messages,
        tools: subTools,
        provider: opts.llm.provider,
        base_url: opts.llm.base_url || '',
        api_key: opts.llm.api_key || '',
        model: opts.llm.model,
        temperature: opts.llm.temperature ?? 0.7,
        max_tokens: opts.llm.max_tokens,
        maxTurns: opts.maxTurns ?? 200,
        beforeToolCall: subHook,
      }
      const emit = (event: AgentEvent): void => {
        transcript.push(event)
        // 子 agent token 实时转发给父循环（tool_update 流式展示）
        if (event.type === 'message_update' && event.message && event.message.content) {
          onPartial?.(event.message.content)
        }
      }
      try {
        await runTurn(subConfig, signal || new AbortController().signal, emit)
      } catch (e) {
        transcript.push({
          type: 'agent_end',
          messages,
        } as AgentEvent)
        const err = e as Error
        return `Subagent failed: ${err.message}`
      }
      return formatSubAgentResult(def.name, messages, transcript)
    },
  }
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
