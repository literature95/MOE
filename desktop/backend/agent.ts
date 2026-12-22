// Layer 3/4：agent 纯循环 runTurn + 有状态封装 TurnAgent（见 TURN-BASED-LOOP.md §8/§9）
// runTurn 是 chat.ts 流式循环的 AgentEvent 化版本，供子 agent / continue / 未来 SDK 复用
import { getLLM } from './models/llm'
import type { LLMMessage, ToolDef as LLMToolDef } from './models/llm'
import { TimingCollector } from './timing'
import { prepareToolBatch, executePreparedToolBatch } from './tools/pipeline'
import {
  createPlanModeTools,
  createPlanModeState,
  savePlanFile,
  EXIT_PLAN_MODE_TOOL_NAME,
} from './tools/plan-mode'
import type { PlanModeState } from './tools/plan-mode'
import { estimateTokens } from './models/tokens'
import { isContextLengthError, applyToolResultBudget } from './store/compaction'
import { saveActiveTurn, saveTurn } from './store/session'
import { createPermissionHook } from './permissions'
import type { PermissionManager } from './permissions'
import { runPostSamplingHooks } from './hooks/postSamplingHooks'
import { setSkillLLMConfig } from './tools/skill-tool'
import type {
  TurnMessage,
  ToolCallArg,
  AgentEvent,
  AgentLoopConfig,
  RunTurn,
  ToolResultEntry,
  PermissionMode,
} from './types'

const RESUME_META_PROMPT =
  'Output token limit hit. Resume directly with the final response, or continue with your tool calls.'
const TRUNCATED_TOOL_FAILURE = '响应达到输出上限，参数可能不完整，请以完整参数重发'
const MAX_OUTPUT_TOKENS = 65536
const DEFAULT_MAX_TURNS = 100
const DEFAULT_MAX_RETRIES = 3
const RETRY_BASE_MS = 1000
const RETRY_MAX_MS = 32000

interface WireToolCall {
  id: string
  type: string
  function: { name: string; arguments: string }
}

function toWireCalls(calls: Array<{ id: string; name: string; args: Record<string, unknown> }>): WireToolCall[] {
  return calls.map((tc) => ({
    id: tc.id,
    type: 'function',
    function: { name: tc.name, arguments: JSON.stringify(tc.args) },
  }))
}

function toBatchCalls(wire: WireToolCall[]): ToolCallArg[] {
  return wire.map((tc) => {
    let args: Record<string, unknown> = {}
    try {
      args = tc.function.arguments ? JSON.parse(tc.function.arguments) : {}
    } catch (_e) {
      args = {}
    }
    return { id: tc.id, name: tc.function.name, args }
  })
}

export function isRetryableError(e: Error | string): boolean {
  const msg = String((e && (e as Error).message) || e || '')
  if (/401|403/.test(msg)) return false
  return /429|5[0-9]{2}|fetch failed|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|ECONNABORTED|EAI_AGAIN|terminated|socket hang up|other side closed|connection reset|UND_ERR_|overloaded|too busy|temporarily|timeout/i.test(msg)
}

export function retryBackoffMs(attempt: number): number {
  // 2^n 基准 + 25% jitter，上限 32s（§9.2）
  const base = Math.min(RETRY_BASE_MS * Math.pow(2, Math.max(0, attempt - 1)), RETRY_MAX_MS)
  const jitter = base * (0.25 + Math.random() * 0.25)
  return Math.min(jitter, RETRY_MAX_MS)
}

export interface RetryOptions {
  maxRetries?: number
  signal?: AbortSignal
}

export async function withRetry<T>(fn: () => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const maxRetries = opts.maxRetries ?? DEFAULT_MAX_RETRIES
  let attempt = 0
  for (;;) {
    try {
      return await fn()
    } catch (e) {
      if (opts.signal?.aborted) throw e
      if (attempt >= maxRetries || !isRetryableError(e as Error)) throw e
      attempt++
      await new Promise((r) => setTimeout(r, retryBackoffMs(attempt)))
    }
  }
}

export interface RunOutcome {
  messages: TurnMessage[]
  stopReason: 'stop' | 'error' | 'aborted'
  lastError?: string
}

type StreamReason = 'stop' | 'length' | 'tool_calls' | 'error' | 'aborted'

interface StreamResult {
  fullContent: string
  wireCalls: WireToolCall[]
  reason: StreamReason
}

function buildLlm(config: AgentLoopConfig, timing?: TimingCollector) {
  return getLLM({
    provider: config.provider,
    base_url: config.base_url,
    api_key: config.api_key,
    model: config.model,
    temperature: config.temperature ?? 0.7,
    max_tokens: config.max_tokens,
    onHeaders: timing ? () => timing.mark('headers') : undefined,
    onFirstToken: timing ? () => timing.mark('firstToken') : undefined,
  })
}

type StreamYield = { content: string }

/**
 * Layer 3 纯函数循环（§8.1 双层 + §8.2 length 三级恢复 + §9.2 重试）。
 */
export const runTurn: RunTurn = async (config, signal, emit) => {
  const messages: TurnMessage[] = [...config.messages]
  // T1.6 修复：systemPrompt 前置注入（此前 TurnAgent/子代理链路从未携带 system 消息）
  // 已有 system 消息（chat 链路）不重复注入
  const sysRole = 'system' as unknown as TurnMessage['role']
  if (config.systemPrompt && !messages.some((m) => m.role === sysRole)) {
    messages.unshift({ role: sysRole, content: config.systemPrompt } as TurnMessage)
  }
  const maxTurns = config.maxTurns ?? DEFAULT_MAX_TURNS
  const maxRetries = config.maxRetries ?? DEFAULT_MAX_RETRIES
  const timing = process.env.MOE_TIMING_DISABLED === '1' ? undefined : new TimingCollector(config.timingSession)
  let llm = buildLlm(config, timing)
  let upgradedTokens = false
  let turnCount = 0
  let lastError = ''
  const outcome: RunOutcome = { messages, stopReason: 'stop' }

  const emitEvent = (event: AgentEvent): void => {
    void Promise.resolve(emit(event)).catch((e) =>
      console.error('[agent] emit error:', (e as Error).message)
    )
  }

  // 单次 LLM 流式应答（token → message_update，网络错误按 §9.2 重试）
  // §12.3 反应式压缩：413/prompt-too-long → 强压上下文后重试一次
  let reactiveCompacted = false
  async function* streamOnce(
    msgs: TurnMessage[]
  ): AsyncGenerator<StreamYield, StreamResult> {
    let fullContent = ''
    let wireCalls: WireToolCall[] = []
    let reason: StreamReason = 'stop'
    let attempt = 0
    for (;;) {
      let yielded = false
      try {
        for await (const event of llm.astream(
          msgs as unknown as LLMMessage[],
          config.tools as unknown as LLMToolDef[] | undefined,
          signal
        )) {
          if (event.type === 'token') {
            fullContent += event.content
            yielded = true
            yield { content: event.content }
          } else if (event.type === 'complete') {
            fullContent = event.content || fullContent
            wireCalls = toWireCalls(event.tool_calls || [])
            reason = event.stopReason
            // T1.3：每次采样完成触发 post-sampling hooks（子代理/cron 链路同样生效；
            // ctx 无 sessionId，hook 按需自行区分链路）
            await runPostSamplingHooks(
              {
                model: config.model,
                messages: msgs,
                assistantMessage: {
                  role: 'assistant',
                  content: fullContent,
                  tool_calls: wireCalls.length ? (wireCalls as unknown as TurnMessage['tool_calls']) : undefined,
                } as TurnMessage,
                stopReason: reason,
                usage: event.usage,
                turnCount: turnCount + 1,
              },
              signal
            )
          }
        }
        break
      } catch (e) {
        if (signal.aborted) {
          reason = 'aborted'
          break
        }
        const err = e as Error
        if (!yielded && !reactiveCompacted && config.maybeCompact && isContextLengthError(err)) {
          const result = await config.maybeCompact(
            { messages: msgs, tokens: Number.MAX_SAFE_INTEGER },
            signal
          )
          if (result) {
            reactiveCompacted = true
            msgs.splice(0, msgs.length, ...result.messages)
            continue
          }
        }
        if (yielded || attempt >= maxRetries || !isRetryableError(err)) {
          reason = 'error'
          lastError = err.message
          break
        }
        attempt++
        await new Promise((r) => setTimeout(r, retryBackoffMs(attempt)))
      }
    }
    return { fullContent, wireCalls, reason }
  }

  // 迭代生成器并实时上送 token（不等待整轮完成；每次 message_update 是增量 delta）
  async function drain(gen: AsyncGenerator<StreamYield, StreamResult>): Promise<StreamResult> {
    while (true) {
      const it = await gen.next()
      if (it.done) return it.value
      if (it.value.content) {
        emitEvent({
          type: 'message_update',
          message: { role: 'assistant', content: it.value.content },
        })
      }
    }
  }

  // 转发 yield 并取 return 值（length 恢复轮用，由外层 drain 逐 token 上送）
  async function* forward(
    gen: AsyncGenerator<StreamYield, StreamResult>
  ): AsyncGenerator<StreamYield, StreamResult> {
    while (true) {
      const it = await gen.next()
      if (it.done) return it.value
      yield it.value
    }
  }

  // §8.2 length 三级恢复
  async function* recoverFromLength(
    msgs: TurnMessage[]
  ): AsyncGenerator<StreamYield, StreamResult> {
    let attempt = 0
    while (attempt < 3) {
      if (attempt === 0 && !upgradedTokens && (config.max_tokens ?? 0) < MAX_OUTPUT_TOKENS) {
        upgradedTokens = true
        config.max_tokens = MAX_OUTPUT_TOKENS
        llm = buildLlm(config, timing)
      } else {
        msgs.push({ role: 'user', content: RESUME_META_PROMPT } as TurnMessage)
      }
      attempt++
      const r = yield* forward(streamOnce(msgs))
      msgs.push({
        role: 'assistant',
        content: r.fullContent,
        tool_calls: r.wireCalls.length ? (r.wireCalls as unknown as TurnMessage['tool_calls']) : undefined,
      } as TurnMessage)
      if (r.reason !== 'length') return r
    }
    return { fullContent: '', wireCalls: [], reason: 'stop' }
  }

  emitEvent({ type: 'agent_start' })

  // 六时钟 observation 起点：turn 开始 / 上轮工具结果回填完成
  let obsStart = timing?.now
  outer: while (true) {
    emitEvent({ type: 'turn_start' })
    inner: while (true) {
      // ① steering 注入
      if (config.getSteeringMessages) {
        const steering = await config.getSteeringMessages()
        if (steering && steering.length) messages.push(...steering)
      }
      if (signal.aborted) {
        outcome.stopReason = 'aborted'
        break outer
      }

      // ② 循环顶部压缩检查（Layer 7 挂载点）
      // T2.2a 移除外层门限：三层决策集中在 maybeCompact 内部（50% micro / 80% auto）
      // P1-1 发送前工具结果预算裁剪（先于压缩：让压缩看到更小的上下文）
      applyToolResultBudget(messages)
      if (config.maybeCompact) {
        const tokens = estimateTokens(messages, config.lastUsage)
        const result = await config.maybeCompact({ messages, tokens }, signal)
        if (result) {
          messages.splice(0, messages.length, ...result.messages)
          emitEvent({ type: 'compact_boundary', summary: result.summary, replaced: result.replaced, tier: result.tier })
        }
      }

      // ③ 流式应答（六时钟 begin：observation 到此结束，请求发出）
      timing?.begin('reply', { model: config.model, provider: config.provider }, obsStart)
      timing?.mark('requestSent')
      obsStart = undefined
      const out = await drain(streamOnce(messages))
      const { fullContent, wireCalls, reason } = out
      timing?.mark('streamEnd')
      messages.push({
        role: 'assistant',
        content: fullContent,
        tool_calls: wireCalls.length ? (wireCalls as unknown as TurnMessage['tool_calls']) : undefined,
        stopReason: reason,
      } as TurnMessage)
      emitEvent({ type: 'message_end', message: messages[messages.length - 1] })

      if (reason === 'aborted') {
        timing?.finish('aborted')
        outcome.stopReason = 'aborted'
        break outer
      }
      if (reason === 'error') {
        timing?.finish('error', lastError)
        outcome.stopReason = 'error'
        outcome.lastError = lastError
        break outer
      }

      // ④ length 三级恢复
      let finalCalls = wireCalls
      if (reason === 'length') {
        const r = await drain(recoverFromLength(messages))
        timing?.mark('streamEnd')
        if (r.reason === 'aborted') {
          timing?.finish('aborted')
          outcome.stopReason = 'aborted'
          break outer
        }
        if (r.reason === 'error') {
          timing?.finish('error', lastError)
          outcome.stopReason = 'error'
          outcome.lastError = lastError
          break outer
        }
        finalCalls = r.wireCalls
      }

      const batchCalls = toBatchCalls(finalCalls)
      if (!batchCalls.length) {
        timing?.mark('toolEnd')
        timing?.finish('ok')
        obsStart = timing?.now
        break inner
      }
      timing?.setAction(batchCalls.map((c) => c.name).join(',').slice(0, 120))

      // ⑤ 工具批执行（Layer 2 管道，两段式）：先 prepare（含 §10 权限决策）→ 发执行事件 → 执行
      const preparedBatch = await prepareToolBatch(
        batchCalls,
        { messages },
        { tools: config.tools, beforeToolCall: config.beforeToolCall },
        signal
      )
      for (const { call } of preparedBatch) {
        emitEvent({
          type: 'tool_execution_start',
          toolCallId: call.id,
          toolName: call.name,
          args: call.args,
        })
      }
      const batch = await executePreparedToolBatch(
        preparedBatch,
        { messages },
        { tools: config.tools, beforeToolCall: config.beforeToolCall },
        signal,
        (id, chunk) =>
          emitEvent({ type: 'tool_execution_update', toolCallId: id, partial: chunk })
      )
      timing?.mark('toolEnd')
      for (const r of batch.results) {
        emitEvent({
          type: 'tool_execution_end',
          toolCallId: r.toolCallId,
          toolName: batchCalls.find((c) => c.id === r.toolCallId)?.name || '',
          result: r.result,
          isError: r.isError,
        })
        messages.push({ role: 'tool', content: r.result, tool_call_id: r.toolCallId } as TurnMessage)
      }
      timing?.mark('feedback')
      timing?.finish(signal.aborted ? 'aborted' : 'ok')
      // 下轮 observation 从本轮工具结果回填完成开始
      obsStart = timing?.now
      if (signal.aborted) {
        outcome.stopReason = 'aborted'
        break outer
      }
      // ⑥ terminate 语义
      if (batch.terminate) break inner
    }

    emitEvent({ type: 'turn_end', message: messages[messages.length - 1], toolResults: [] })
    turnCount++
    if (turnCount >= maxTurns) {
      outcome.stopReason = 'error'
      outcome.lastError = `maxTurns exceeded (${maxTurns})`
      break outer
    }
    // 外层 followUp 检查
    const followUps = config.getFollowUpMessages ? await config.getFollowUpMessages() : []
    if (followUps && followUps.length) {
      messages.push(...followUps)
      continue outer
    }
    break outer
  }

  emitEvent({ type: 'agent_end', messages })
  return outcome.messages
}

// ---- TurnAgent 有状态封装（§9.1）----

export type QueueMode = 'all' | 'one-at-a-time'

export type TurnListener = (event: AgentEvent) => void | Promise<void>

export interface TurnAgentOptions {
  systemPrompt: string
  provider: string
  base_url?: string
  api_key?: string
  model: string
  temperature?: number
  max_tokens?: number
  tools?: AgentLoopConfig['tools']
  maxTurns?: number
  maxRetries?: number
  steeringMode?: QueueMode
  contextWindow?: number
  maybeCompact?: AgentLoopConfig['maybeCompact']
  permissionMode?: PermissionMode
  permissions?: PermissionManager
  /** 注入 plan mode 两工具（enter/exit_plan_mode），会话内状态随本实例保存（§11.1） */
  planMode?: boolean
  sessionId?: string
  savePlan?: (plan: string) => string
  /** §13 注入子 agent 工具（agent：递归 runTurn） */
  agentTool?: boolean
  workspace?: string
}

export class TurnAgent {
  state: {
    systemPrompt: string
    model: string
    messages: TurnMessage[]
    turnCount: number
    isStreaming: boolean
  }
  steeringQueue: TurnMessage[] = []
  followUpQueue: TurnMessage[] = []
  steeringMode: QueueMode

  private listeners: TurnListener[] = []
  private controller: AbortController | null = null
  private idle: Promise<TurnMessage[]> = Promise.resolve([])
  private opts: AgentLoopConfig
  private planState: PlanModeState | null = null
  private sessionId: string | null

  constructor(options: TurnAgentOptions) {
    // T1.6 技能工具：本代理（含 cron/daemon 链路）复用当前 LLM 配置
    setSkillLLMConfig({
      provider: options.provider,
      base_url: options.base_url,
      api_key: options.api_key,
      model: options.model,
      temperature: options.temperature,
      max_tokens: options.max_tokens,
    })
    this.steeringMode = options.steeringMode ?? 'all'
    this.sessionId = options.sessionId || null
    // §11 plan mode：注入两工具 + 会话内 plan 状态（权限模式随 state.currentMode 动态切换）
    let tools = options.tools ?? []
    if (options.planMode) {
      this.planState = createPlanModeState(options.permissionMode || 'default')
      const planTools = createPlanModeTools(
        {
          getPermissionMode: () => this.planState!.current,
          setPermissionMode: (mode) => {
            this.planState!.current = mode
          },
          savePlan:
            options.savePlan ||
            ((plan) => savePlanFile(plan, options.sessionId || 'agent', this.planState!)),
        },
        this.planState
      )
      tools = [...tools, planTools.enterPlanModeTool, planTools.exitPlanModeTool]
    }
    if (options.agentTool) {
      // 延迟加载：打破 agent → agent-tool → forked-agent → permissions → registry 的循环依赖
      // （daemon 从 missions/runner 进入时 registry 会被权限模块提前加载，顶层导入 agent-tool 会拿到未初始化导出）
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { createAgentTool } = require('./tools/agent-tool') as typeof import('./tools/agent-tool')
      // §13 子 agent：父工具集（当前列表不含 agent 自身）+ 父 LLM 配置 + 压缩器透传
      const agentTool = createAgentTool({
        llm: {
          provider: options.provider,
          base_url: options.base_url,
          api_key: options.api_key,
          model: options.model,
          temperature: options.temperature,
          max_tokens: options.max_tokens,
        },
        tools,
        workspace: options.workspace,
        maybeCompact: options.maybeCompact,
        contextWindow: options.contextWindow,
      })
      tools = [...tools, agentTool]
    }
    this.opts = {
      systemPrompt: options.systemPrompt,
      provider: options.provider,
      base_url: options.base_url,
      api_key: options.api_key,
      model: options.model,
      temperature: options.temperature,
      max_tokens: options.max_tokens,
      tools: options.tools ?? [],
      maxTurns: options.maxTurns,
      maxRetries: options.maxRetries,
      contextWindow: options.contextWindow,
      maybeCompact: options.maybeCompact,
      permissionMode: options.permissionMode,
      beforeToolCall: options.permissions
        ? (() => {
            const baseHook = createPermissionHook(options.permissions!, {
              mode: options.permissionMode || 'default',
              modeRef: this.planState || undefined,
              tools,
              onRequest: (req) =>
                this.emit({
                  type: 'permission_request',
                  requestId: req.requestId,
                  toolCallId: req.toolCallId,
                  toolName: req.toolName,
                  args: req.args,
                  reason: req.reason,
                }),
            })
            // §11 exit_plan_mode 批准标记：仅权限链 allow 时才允许写盘退出
            return async (
              ctx: { toolCall: { id: string; name: string; args: unknown }; messages: unknown[] },
              sig?: AbortSignal
            ) => {
              const d = await baseHook(ctx, sig)
              if (
                d &&
                d.permission === 'allow' &&
                ctx.toolCall.name === EXIT_PLAN_MODE_TOOL_NAME &&
                this.planState
              ) {
                this.planState.exitApproved = true
              }
              return d
            }
          })()
        : undefined,
      messages: [],
      getSteeringMessages: async () => {
        if (!this.steeringQueue.length) return []
        if (this.steeringMode === 'one-at-a-time') return this.steeringQueue.splice(0, 1)
        const all = [...this.steeringQueue]
        this.steeringQueue = []
        return all
      },
      getFollowUpMessages: async () => {
        if (!this.followUpQueue.length) return []
        if (this.steeringMode === 'one-at-a-time') return this.followUpQueue.splice(0, 1)
        const all = [...this.followUpQueue]
        this.followUpQueue = []
        return all
      },
    }
    this.state = {
      systemPrompt: options.systemPrompt,
      model: options.model,
      messages: this.opts.messages,
      turnCount: 0,
      isStreaming: false,
    }
  }

  subscribe(fn: TurnListener): () => void {
    this.listeners.push(fn)
    return () => {
      this.listeners = this.listeners.filter((l) => l !== fn)
    }
  }

  private emit(event: AgentEvent): void {
    for (const l of this.listeners) {
      void Promise.resolve(l(event)).catch((e) =>
        console.error('[agent] listener error:', (e as Error).message)
      )
    }
  }

  steer(message: TurnMessage | string): void {
    this.steeringQueue.push(typeof message === 'string' ? { role: 'user', content: message } : message)
  }

  followUp(message: TurnMessage | string): void {
    this.followUpQueue.push(typeof message === 'string' ? { role: 'user', content: message } : message)
  }

  abort(): void {
    this.controller?.abort()
  }

  reset(): void {
    this.controller?.abort()
    this.steeringQueue = []
    this.followUpQueue = []
    this.state.messages = []
    this.state.turnCount = 0
    if (this.planState) {
      this.planState.active = false
      this.planState.prePlanMode = null
      this.planState.current = this.opts.permissionMode || 'default'
      this.planState.exitApproved = false
    }
  }

  /** §11 会话内 plan 状态访问器（UI 展示用） */
  get planMode(): boolean {
    return this.planState?.active ?? false
  }

  async waitForIdle(): Promise<void> {
    await this.idle
  }

  private runFromCurrent(): Promise<TurnMessage[]> {
    this.controller = new AbortController()
    const signal = this.controller.signal
    this.state.isStreaming = true
    // §14.1 turn 级 save point（TurnAgent 提供 sessionId 时始终写入）
    const turnN = this.state.turnCount + 1
    if (this.sessionId) saveActiveTurn(this.sessionId, turnN, this.state.messages)
    const run = runTurn(this.opts, signal, (event) => this.emit(event))
    this.idle = run.then(
      (msgs) => {
        this.state.messages = msgs
        this.state.turnCount++
        this.state.isStreaming = false
        this.controller = null
        if (this.sessionId) saveTurn(this.sessionId, turnN, msgs, [])
        return msgs
      },
      (e) => {
        // handleRunFailure：合成 error/aborted assistant 消息走完事件流（§9.1）
        const reason: TurnMessage['stopReason'] = signal.aborted ? 'aborted' : 'error'
        const synth: TurnMessage = { role: 'assistant', content: `运行失败：${(e as Error).message}`, stopReason: reason }
        this.state.messages.push(synth)
        this.emit({ type: 'message_end', message: synth })
        this.emit({ type: 'turn_end', message: synth, toolResults: [] as ToolResultEntry[] })
        this.state.isStreaming = false
        this.controller = null
        if (this.sessionId) saveTurn(this.sessionId, turnN, this.state.messages, [])
        return this.state.messages
      }
    )
    return this.idle
  }

  async prompt(input: string | TurnMessage | TurnMessage[]): Promise<TurnMessage[]> {
    if (this.state.isStreaming) await this.idle
    if (typeof input === 'string') {
      this.state.messages.push({ role: 'user', content: input } as TurnMessage)
    } else if (Array.isArray(input)) {
      this.state.messages.push(...input)
    } else {
      this.state.messages.push(input)
    }
    return this.runFromCurrent()
  }

  async continue(): Promise<TurnMessage[]> {
    // §9.3 continue 语义
    if (this.state.isStreaming) await this.idle
    const last = this.state.messages[this.state.messages.length - 1]
    if (last && last.role === 'assistant') {
      if (this.steeringQueue.length) {
        // 有 steering：循环顶部 getSteeringMessages 注入后从 context 续跑
        return this.runFromCurrent()
      }
      throw new Error('continue 失败：最后一条是 assistant 且无 steering，请先 steer() 或 prompt()')
    }
    // 最后一条是 user/tool → 直接复用 context 续跑（不加新 prompt）
    return this.runFromCurrent()
  }
}
