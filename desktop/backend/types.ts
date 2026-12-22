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
  /** 多模态图片（data URL 列表，仅 user 消息使用） */
  images?: string[]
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
  | { type: 'compact_boundary'; summary: string; replaced: number; tier?: 'micro' | 'auto' }
  | { type: 'turn_end'; message: TurnMessage; toolResults: ToolResultEntry[] }
  | { type: 'agent_end'; messages: TurnMessage[] }

export type AgentEventSink = (event: AgentEvent) => Promise<void> | void

// T1.2 会话级用量摘要（done 事件携带；与 store/memory.ts 的 SessionUsageInfo 同形状）
export interface SessionUsageSummary {
  model: string
  requests: number
  input_tokens: number
  output_tokens: number
  cache_read_tokens: number
  cache_write_tokens: number
  total_tokens: number
  cost_usd: number
}

export type ChatEvent =
  | { type: 'session'; session_id: string }
  | { type: 'token'; content: string }
  | { type: 'tool_start'; name: string; args: Record<string, unknown> }
  | { type: 'tool_end'; name: string; result: string; ok: boolean }
  | { type: 'choices'; choices: unknown[] }
  | { type: 'done'; usage?: SessionUsageSummary }
  | { type: 'error'; message: string }
| { type: 'turn_start' }
| { type: 'turn_end' }
| {
    type: 'retry'
    attempt: number
    delay_ms: number
    reason?: string
    keep_chars?: number
    discarded_chars?: number
  }
| { type: 'tool_update'; name: string; partial: string }
  | { type: 'permission_request'; request_id: string; name: string; args: Record<string, unknown>; reason: string }
  | { type: 'compact'; summary: string; replaced: number; tier?: 'micro' | 'auto' }
  | { type: 'steer'; content: string }

export type ToolCategory =
  | 'file'
  | 'search'
  | 'shell'
  | 'exec'
  | 'web'
  | 'agent'
  | 'task'
  | 'system'
  | 'mcp'
  | 'skill'
  | 'mission'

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
  // ===== 阶段 0 扩展：元数据化（全部可选，向后兼容）=====
  /** 参数校验：返回错误信息（非 null 即拒绝调用） */
  validateInput?: (args: Record<string, unknown>) => string | null
  /** 只读判定：权限引擎消费，命中时自动放行（bash 的 git status/ls 等） */
  isReadOnly?: (args: Record<string, unknown>) => boolean
  /** 不可逆操作标记（删除/覆盖/发送） */
  isDestructive?: boolean
  /** 权限引擎精确路径判定：取代 hasPathEscape 猜参数 */
  getPath?: (args: Record<string, unknown>) => string | null
  /** 门控：平台/env/依赖不满足时从装配集剔除 */
  isEnabled?: () => boolean
  /** 输出超过该字符数时落盘为 persisted-output，返回预览+路径 */
  maxResultSizeChars?: number
  /** 工具分类（UI 分组/权限推导用） */
  category?: ToolCategory
  /** plan 模式放行（只读工具应置 true） */
  planSafe?: boolean
  /** 需要工作区：无工作区时从装配集剔除 */
  needsWorkspace?: boolean
  /** 多模态输入标记（图片/PDF/ipynb） */
  visualInput?: boolean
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
  /** T2.2 三层压缩层级：micro（无 LLM 丢旧 tool_result）/ auto（LLM 摘要） */
  tier?: 'micro' | 'auto'
}

// T1.3 Post-sampling Hook：每次 LLM 采样完成后调用（对齐 CC postSamplingHooks.ts）
// 后台副动作（记忆提取/摘要/审计）经此注册表从主循环解耦：hook 失败不打断主循环
export interface PostSamplingHookContext {
  sessionId?: string
  model?: string
  messages: TurnMessage[]
  assistantMessage: TurnMessage
  stopReason?: string
  usage?: { promptTokens: number; completionTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number }
  turnCount: number
}

export type PostSamplingHook = (
  ctx: PostSamplingHookContext,
  signal?: AbortSignal
) => Promise<void> | void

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
  /** 六时钟延迟采集的会话标识（缺省 'default'；可用环境变量 MOE_TIMING_DISABLED=1 关闭） */
  timingSession?: string
}

export type RunTurn = (
  config: AgentLoopConfig,
  signal: AbortSignal,
  emit: AgentEventSink
) => Promise<TurnMessage[]>

// Nota 生命周期事件钩子：生命周期节点 = 挂载点（对齐 dsh 三语义 emit/serial/waterfall）
// emit（通知）/ serial（决策链：任一 deny → deny）/ waterfall（可改写：值链传递）
export type NotaEvent =
  | 'user_prompt_submit' // waterfall：可改写用户消息文本
  | 'pre_sampling' // waterfall：可改写请求（ctx.messages 原地改，或返回 content 追加 user 消息）
  | 'tool_pre_execute' // serial：deny 拦截工具调用（先于权限链）
  | 'pre_compact' // serial：deny 跳过本次压缩
  | 'post_compact' // emit：压缩完成通知
  | 'subagent_start' // emit：子代理启动通知
  | 'subagent_end' // emit：子代理结束通知

export interface NotaHookResult {
  decision?: 'allow' | 'deny'
  content?: string
}

export interface NotaHookContext {
  sessionId?: string
  /** 执行器注入的当前事件名（调用方无需填写） */
  event?: NotaEvent
  [key: string]: unknown
}

export type NotaHook = (
  ctx: NotaHookContext,
  signal?: AbortSignal
) => Promise<NotaHookResult | void> | NotaHookResult | void
