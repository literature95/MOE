// T2.4 Forked Agent 统一后台底座（CC src/utils/forkedAgent.ts 降级）
// cache-safe 原则：子代理/技能 fork 的 tools 数组与父会话完全一致（不裁剪工具 schema），
// 权限边界用「拒绝」实现（beforeToolCall hook），而非从 prompt 移除 → 工具段前缀一致保 prompt cache 命中。
// 供：技能子代理（skill-tool）、agent 子代理（agent-tool 前台/后台）、未来摘要/记忆子任务复用。
import type { AgentEvent, AgentLoopConfig, ToolDef, TurnMessage } from './types'
import { runTurn } from './agent'
import { isDangerousCommand, hasPathEscape, commandOf } from './permissions'

export interface RunForkedAgentOptions {
  systemPrompt?: string
  llm: {
    provider: string
    base_url?: string
    api_key?: string
    model: string
    temperature?: number
    max_tokens?: number
  }
  /** 完整工具集：须与父会话装配顺序一致（cache-safe），不做 schema 裁剪 */
  tools: ToolDef[]
  /** 声明式白名单：缺省 undefined = 全部放行（危险命令/越界等硬规则仍生效） */
  allowedToolNames?: string[]
  /** 硬拒绝名单：与工具名精确匹配 */
  excludedToolNames?: string[]
  /** 硬拒绝前缀：如 skill_*（防递归 fork）、mcp-*（子代理隐藏 MCP） */
  excludedToolPrefixes?: string[]
  workspace?: string
  maxTurns?: number
  maxRetries?: number
  contextWindow?: number
  maybeCompact?: AgentLoopConfig['maybeCompact']
  onEvent?: (event: AgentEvent) => void
}

// fork 子循环 fail-closed 权限钩子：危险命令/路径越界直接 deny（无弹窗，避免嵌套死锁）
// 信任边界：父级工具已过 Layer 5 权限，子循环内其余放行（§13 说明）
function buildForkHook(opts: RunForkedAgentOptions) {
  const denied = new Set(opts.excludedToolNames ?? [])
  const prefixes = opts.excludedToolPrefixes ?? []
  return async (ctx: { toolCall: { id: string; name: string; args: unknown }; messages: unknown[] }) => {
    const name = ctx.toolCall.name
    if (denied.has(name)) return { permission: 'deny' as const, reason: `tool forbidden in forked agent: ${name}` }
    for (const p of prefixes) {
      if (name.startsWith(p)) return { permission: 'deny' as const, reason: `tool forbidden in forked agent: ${name}` }
    }
    if (opts.allowedToolNames && !opts.allowedToolNames.includes(name)) {
      return { permission: 'deny' as const, reason: `tool not in allowed list for this forked agent: ${name}` }
    }
    const args = (ctx.toolCall.args || {}) as Record<string, unknown>
    const command = commandOf(name, args)
    if (command && isDangerousCommand(command)) {
      return { permission: 'deny' as const, reason: 'dangerous command blocked in forked agent' }
    }
    if (opts.workspace && hasPathEscape(args, opts.workspace)) {
      return { permission: 'deny' as const, reason: 'path escapes workspace' }
    }
    return undefined
  }
}

/**
 * Fork 一个独立 agent 循环执行任务，返回完整消息序列（含子代理工具调用记录）。
 * 工具集全量透传（cache-safe），授权边界由 beforeToolCall 运行时拒绝实现。
 */
export async function runForkedAgent(
  opts: RunForkedAgentOptions,
  prompt: string,
  signal?: AbortSignal
): Promise<TurnMessage[]> {
  const config: AgentLoopConfig = {
    systemPrompt: opts.systemPrompt || '',
    messages: [{ role: 'user', content: prompt }],
    tools: opts.tools,
    provider: opts.llm.provider,
    base_url: opts.llm.base_url || '',
    api_key: opts.llm.api_key || '',
    model: opts.llm.model,
    temperature: opts.llm.temperature ?? 0.7,
    max_tokens: opts.llm.max_tokens,
    maxTurns: opts.maxTurns ?? 100,
    maxRetries: opts.maxRetries,
    beforeToolCall: buildForkHook(opts),
    maybeCompact: opts.maybeCompact,
    contextWindow: opts.contextWindow,
  }
  const emit = opts.onEvent ? (event: AgentEvent) => opts.onEvent!(event) : () => {}
  return runTurn(config, signal ?? new AbortController().signal, emit)
}
