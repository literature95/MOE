// Layer 0 类型协议：turn-based 循环的共享类型契约（见 TURN-BASED-LOOP.md §4/§5）
// 纯类型文件，不依赖任何模块，供 Layer 1-9 引用

export interface ToolCallArg {
  id: string
  name: string
  args: Record<string, unknown>
}

export interface TurnMessage {
  role: 'user' | 'assistant' | 'tool'
  content: string
  tool_calls?: ToolCallArg[]
  tool_call_id?: string
  stopReason?: 'stop' | 'length' | 'tool_calls' | 'error' | 'aborted'
  errorMessage?: string
  timestamp?: number
}

export interface ToolResultEntry {
  toolCallId: string
  result: string
  isError: boolean
}

export type AgentEvent =
  | { type: 'agent_start' }
  | { type: 'turn_start' }
  | { type: 'message_start'; message: TurnMessage }
  | { type: 'message_update'; message: TurnMessage }
  | { type: 'message_end'; message: TurnMessage }
  | { type: 'tool_execution_start'; toolCallId: string; toolName: string; args: unknown }
  | { type: 'tool_execution_update'; toolCallId: string; partial: string }
  | { type: 'tool_execution_end'; toolCallId: string; toolName: string; result: string; isError: boolean }
  | { type: 'permission_request'; requestId: string; toolCallId: string; toolName: string; args: unknown; reason: string }
  | { type: 'compact_boundary'; summary: string; replaced: number }
  | { type: 'turn_end'; message: TurnMessage; toolResults: ToolResultEntry[] }
  | { type: 'agent_end'; messages: TurnMessage[] }

export type AgentEventSink = (event: AgentEvent) => Promise<void> | void

export type ChatEvent =
  | { type: 'session'; session_id: string }
  | { type: 'token'; content: string }
  | { type: 'tool_start'; name: string; args: Record<string, unknown> }
  | { type: 'tool_end'; name: string; result: string; ok: boolean }
  | { type: 'choices'; choices: unknown[] }
  | { type: 'done' }
  | { type: 'error'; message: string }
  | { type: 'turn_start' }
  | { type: 'turn_end' }
  | { type: 'tool_update'; name: string; partial: string }
  | { type: 'permission_request'; request_id: string; name: string; args: Record<string, unknown>; reason: string }
  | { type: 'compact'; summary: string; replaced: number }

export interface ToolDef {
  name: string
  description: string
  parameters: Record<string, unknown>
  invoke: (
    args: Record<string, unknown>,
    signal?: AbortSignal,
    onPartial?: (chunk: string) => void
  ) => string | Promise<string>
  concurrent?: boolean
  truncate?: 'head' | 'tail' | 'none'
  checkPermissions?: (args: Record<string, unknown>) => 'allow' | 'ask' | 'deny'
  prepareArguments?: (args: Record<string, unknown>) => Record<string, unknown>
}

export type PermissionMode = 'default' | 'auto' | 'bypass' | 'plan'

export interface BeforeToolCallContext {
  toolCall: { id: string; name: string; args: unknown }
  messages: TurnMessage[]
}

export type BeforeToolCallResult = {
  block?: boolean
  reason?: string
  permission?: 'allow' | 'ask' | 'deny'
}

export interface AfterToolCallContext {
  toolCall: { id: string; name: string; args: unknown }
  messages: TurnMessage[]
  result: string
  isError: boolean
}

export interface AfterToolCallResult {
  content?: string
  terminate?: boolean
  usage?: unknown
}

export interface CompactionResult {
  messages: TurnMessage[]
  summary: string
  replaced: number
}

export interface AgentLoopConfig {
  systemPrompt: string
  messages: TurnMessage[]
  tools: ToolDef[]
  provider: string
  base_url?: string
  api_key?: string
  model: string
  temperature?: number
  max_tokens?: number
  maxTurns?: number
  maxRetries?: number
  contextWindow?: number
  lastUsage?: { input: number; inputLength: number }
  permissionMode?: PermissionMode
  beforeToolCall?: (ctx: BeforeToolCallContext, signal?: AbortSignal) => Promise<BeforeToolCallResult | undefined>
  afterToolCall?: (ctx: AfterToolCallContext, signal?: AbortSignal) => Promise<AfterToolCallResult | undefined>
  maybeCompact?: (
    ctx: { messages: TurnMessage[]; tokens: number },
    signal?: AbortSignal
  ) => Promise<CompactionResult | undefined>
  getSteeringMessages?: () => Promise<TurnMessage[]>
  getFollowUpMessages?: () => Promise<TurnMessage[]>
}

export type RunTurn = (
  config: AgentLoopConfig,
  signal: AbortSignal,
  emit: AgentEventSink
) => Promise<TurnMessage[]>
