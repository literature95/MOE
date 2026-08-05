// streamChat 核心：turn-based 双层循环（见 TURN-BASED-LOOP.md §8）
// 零框架：调用 llm.js 的 astream，yield ChatEvent 给 HTTP/IPC 层
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { getLLM } from './models/llm'
import type { LLMMessage, ToolDef as LLMToolDef } from './models/llm'
import { recordUsage } from './models/usage'
import { loadSkillsFromDir, matchTriggers, buildSystemPrompt } from './skills/manager'
import type { Skill } from './skills/manager'
import { saveMessages, loadMessages } from './store/memory'
import type { ChatMessage } from './store/memory'
import { saveActiveTurn, saveTurn, saveSummary, getResumeStatus, readSessionFile } from './store/session'
import { setWorkspace, ALL_TOOLS, getToolDescriptions } from './tools/registry'
import { prepareToolBatch, executePreparedToolBatch } from './tools/pipeline'
import { createPlanModeTools, defaultPlanAdapter, getSessionPlanState, EXIT_PLAN_MODE_TOOL_NAME } from './tools/plan-mode'
import { createAgentTool } from './tools/agent-tool'
import { setCronExecutor } from './tools/cron'
import { runTurn } from './agent'
import type { AgentLoopConfig } from './types'
import { getSkillsDir } from './paths'
import { estimateTokens } from './models/tokens'
import { CONTEXT_RESERVE_TOKENS, isContextLengthError } from './store/compaction'
import { createPermissionHook, getPermissionManager } from './permissions'
import type { ChatEvent, ToolCallArg, CompactionResult, TurnMessage, PermissionMode } from './types'

interface ChatConfig {
  provider?: string
  base_url?: string
  api_key?: string
  model?: string
  temperature?: number
  max_tokens?: number
  workspace?: string
  active_skills?: string[]
  system_prompt?: string
  memory_mode?: string
  memory_turns?: number
  contextWindow?: number
  maybeCompact?: (
    ctx: { messages: TurnMessage[]; tokens: number },
    signal?: AbortSignal
  ) => Promise<CompactionResult | undefined>
  permission_mode?: string
  permissions?: import('./permissions').PermissionManager
  /** §14.2 崩溃恢复：以 activeTurn 现场为上下文基座继续（不走 LLM 重放） */
  resume?: boolean
  [key: string]: unknown
}

type StopReason = 'stop' | 'length' | 'tool_calls' | 'error' | 'aborted'

// §8.2 固定文案
const RESUME_META_PROMPT =
  'Output token limit hit. Resume directly with the final response, or continue with your tool calls.'
const TRUNCATED_TOOL_FAILURE = '响应达到输出上限，参数可能不完整，请以完整参数重发'
const MAX_OUTPUT_TOKENS = 65536
const DEFAULT_MAX_TURNS = 100

interface WireToolCall {
  id: string
  type: string
  function: { name: string; arguments: string }
}

// llm.ts 的 ToolCall 是内部形状 {id,name,args}；messages 需 OpenAI 线格式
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

function preview(text: string): string {
  return text.length <= 800 ? text : text.slice(0, 800) + '\n...(已截断)'
}

/**
 * 解析 @file:xxx 引用，注入文件内容。复刻 server.py:261-274
 */
async function resolveContextRefs(text: string, workspace: string): Promise<string> {
  if (!workspace) return text
  const pattern = /@file:([^\s]+)/g
  const refs = [...text.matchAll(pattern)]
  let result = text
  for (const ref of refs) {
    const relPath = ref[1]
    const root = path.resolve(workspace)
    const fullPath = path.resolve(root, relPath)
    // 越界保护
    if (fullPath !== root && !fullPath.startsWith(root + path.sep)) {
      result = result.replace(`@file:${relPath}`, `[${relPath}] (文件不在工作区内)`)
      continue
    }
    try {
      if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
        const content = fs.readFileSync(fullPath, 'utf-8')
        result = result.replace(`@file:${relPath}`, `[${relPath}]\n${content}`)
      } else {
        result = result.replace(`@file:${relPath}`, `[${relPath}] (文件不存在)`)
      }
    } catch (_e) {
      result = result.replace(`@file:${relPath}`, `[${relPath}] (无法读取)`)
    }
  }
  return result
}

/**
 * 从回复文本中提取 ```choices``` 块。复刻 server.py:633-640
 */
function extractChoices(text: string): unknown[] | null {
  const match = text.match(/```choices\n([\s\S]*?)\n```/)
  if (match) {
    try {
      return JSON.parse(match[1])
    } catch (_e) {
      return null
    }
  }
  return null
}

interface StreamOutcome {
  fullContent: string
  wireCalls: WireToolCall[]
  reason: StopReason
}

/**
 * 流式聊天核心：turn-based 双层循环（§8.1）+ length 三级恢复（§8.2）+ AbortSignal 链路（§8.3）。
 * 新增可选第 4 参 signal；前 3 参保持既有语义，向后兼容。
 */
async function* streamChat(
  message: string,
  sessionId: string,
  config: ChatConfig,
  signal?: AbortSignal
): AsyncGenerator<ChatEvent> {
  const customPrompt = config.system_prompt || ''
  const activeSkillNames = config.active_skills || []

  // 加载技能 + 匹配 triggers
  const rootSkills = getSkillsDir()
  const allSkills: Skill[] = fs.existsSync(rootSkills) ? loadSkillsFromDir(rootSkills) : []
  const autoActivated = matchTriggers(message, allSkills)
  const mergedNames = [...new Set([...activeSkillNames, ...autoActivated])]
  const activeSkills = allSkills.filter((s) => mergedNames.includes(s.name))

  if (autoActivated.length) {
    for (const s of allSkills) {
      if (autoActivated.includes(s.name)) {
        const matchedKw = s.triggers.filter((t) => t && message.toLowerCase().includes(t.toLowerCase()))
        console.log(`[skill] activated: ${s.name} | trigger: ${matchedKw} | inject_len: ${s.instructions.length}`)
      }
    }
  } else if (activeSkillNames.length) {
    console.log(`[skill] manual activation: ${activeSkillNames}`)
  } else {
    console.log('[skill] no activation')
  }

  // 技能 model 覆盖
  let modelOverride: string | null = null
  for (const s of activeSkills) {
    if (s.model) {
      modelOverride = s.model
      console.log(`[skill] model override: ${s.model} (from ${s.name})`)
      break
    }
  }

  const systemPrompt = buildSystemPrompt(customPrompt, activeSkills)

  const workspace = config.workspace || ''
  let workspaceTools: typeof ALL_TOOLS | null = null
  let workspaceToolDesc = ''
  if (workspace) {
    setWorkspace(workspace)
    workspaceTools = ALL_TOOLS
    workspaceToolDesc = getToolDescriptions(workspaceTools)
    // 阶段 4 MCP：异步连接 .moe/mcp.json 配置的服务器（幂等,失败仅告警）
    const { ensureMcp } = await import('./tools/mcp')
    void ensureMcp(workspace).catch((e) => console.warn(`[mcp] 初始化失败: ${(e as Error).message}`))
  }

  const memoryMode = config.memory_mode || 'off'
  // 前端发空 sessionId 时用 UUID 兜底（避免落盘成 sessions/.json 孤儿会话）
  const finalSessionId = sessionId || crypto.randomUUID()

  // §11 Layer 6 plan mode：会话级状态 + 两工具注入（权限模式经 modeRef 动态切换）
  const planState = getSessionPlanState(finalSessionId, (config.permission_mode as PermissionMode) || 'default')
  const planTools = createPlanModeTools(defaultPlanAdapter(finalSessionId, planState), planState)

  let history: ChatMessage[] = []
  if (memoryMode !== 'off') {
    history = loadMessages(finalSessionId)
  }

  // 构造 LLM config（技能 model 覆盖优先）
  const llmConfig = {
    provider: config.provider || 'openai',
    base_url: config.base_url || '',
    api_key: config.api_key || '',
    model: modelOverride || config.model || '',
    temperature: config.temperature ?? 0.7,
    max_tokens: config.max_tokens,
  }
  let llm = getLLM(llmConfig)

  const baseBatchTools = [...(workspaceTools ?? []), planTools.enterPlanModeTool, planTools.exitPlanModeTool]
  // §13 Layer 8 子 agent：父工具集（不含 agent 自身）闭包注入，避免无限递归
  const agentTool = createAgentTool({ llm: llmConfig, tools: baseBatchTools, workspace })
  const toolDefs = [...baseBatchTools, agentTool] as unknown as LLMToolDef[]
  const batchTools = [...baseBatchTools, agentTool]
  const abortSignal = signal || new AbortController().signal
  let upgradedMaxTokens = false

  // §10 Layer 5 权限：permission_request 事件先入队，在 yield 点整体冲刷（先弹窗后执行）
  const permissionQueue: ChatEvent[] = []
  function* flushPermissions(): Generator<ChatEvent> {
    while (permissionQueue.length) yield permissionQueue.shift()!
  }
  const basePermissionHook =
    config.permissions || config.permission_mode
      ? createPermissionHook(config.permissions || getPermissionManager(), {
          mode: (config.permission_mode as PermissionMode) || 'default',
          modeRef: planState,
          tools: batchTools,
          workspace,
          onRequest: (req) =>
            permissionQueue.push({
              type: 'permission_request',
              request_id: req.requestId,
              name: req.toolName,
              args: (req.args || {}) as Record<string, unknown>,
              reason: req.reason,
            }),
        })
      : undefined
  // ask_user 工具内发起的请求复用同一弹窗通道（仅生产路径：单例 manager）
  if (!config.permissions) {
    getPermissionManager().setExternalOnRequest((req) =>
      permissionQueue.push({
        type: 'permission_request',
        request_id: req.requestId,
        name: req.toolName,
        args: (req.args || {}) as Record<string, unknown>,
        reason: req.reason,
      })
    )
  }
  // §11 exit_plan_mode 批准标记：仅当权限链 allow 时才允许写盘退出（未启用权限系统时安全降级）
  const permissionHook = basePermissionHook
    ? async (ctx: { toolCall: { id: string; name: string; args: unknown }; messages: unknown[] }, sig?: AbortSignal) => {
        const d = await basePermissionHook(ctx, sig)
        if (d && d.permission === 'allow' && ctx.toolCall.name === EXIT_PLAN_MODE_TOOL_NAME) {
          planState.exitApproved = true
        }
        return d
      }
    : undefined
  // cron 到期执行器：后台 runTurn 独立跑（复用当前 llm 配置与权限链）
  setCronExecutor((job) => {
    const subConfig: AgentLoopConfig = {
      systemPrompt:
        'You are a scheduled automation agent. Execute the scheduled prompt, then report the outcome concisely.',
      messages: [{ role: 'user', content: job.prompt }],
      tools: batchTools,
      provider: llmConfig.provider,
      base_url: llmConfig.base_url || '',
      api_key: llmConfig.api_key || '',
      model: llmConfig.model,
      maxTurns: 50,
      beforeToolCall: permissionHook,
    }
    void runTurn(subConfig, new AbortController().signal, () => {}).catch((e) => {
      console.warn('[cron] job failed:', (e as Error).message)
    })
  })

  let assistantReply = ''
  let runError = ''

  // onPartial 缓冲：回调不能 yield，先入队，在 yield 点整体冲刷
  const partialQueue: Array<{ toolCallId: string; chunk: string }> = []
  const toolNameById = new Map<string, string>()
  function* flushPartials(): Generator<ChatEvent> {
    while (partialQueue.length) {
      const p = partialQueue.shift()!
      yield { type: 'tool_update', name: toolNameById.get(p.toolCallId) || '', partial: p.chunk }
    }
  }

  // 单次 LLM 流式响应（token 转发 + 完整结果/stopReason 返回）
  // §12.3 反应式压缩：413/prompt-too-long → 强压上下文后重试一次
  let reactiveCompacted = false
  async function* streamAssistant(msgs: LLMMessage[]): AsyncGenerator<ChatEvent, StreamOutcome> {
    let fullContent = ''
    let wireCalls: WireToolCall[] = []
    let reason: StopReason = 'stop'
    for (;;) {
      try {
        for await (const event of llm.astream(msgs, toolDefs, abortSignal)) {
          if (event.type === 'token') {
            fullContent += event.content
            assistantReply += event.content
            yield { type: 'token', content: event.content }
          } else if (event.type === 'complete') {
            fullContent = event.content || fullContent
            wireCalls = toWireCalls(event.tool_calls || [])
            reason = event.stopReason
          }
        }
        break
      } catch (e) {
        if (abortSignal.aborted) {
          reason = 'aborted'
          break
        }
        const err = e as Error
        if (
          !reactiveCompacted &&
          config.maybeCompact &&
          isContextLengthError(err)
        ) {
          const result = await config.maybeCompact(
            { messages: msgs as unknown as TurnMessage[], tokens: Number.MAX_SAFE_INTEGER },
            abortSignal
          )
          if (result) {
            reactiveCompacted = true
            // messages[0] 是 system 消息，压缩结果接在其后（§12.4 附件在尾部）
            msgs.splice(1, msgs.length - 1, ...(result.messages as unknown as LLMMessage[]))
            continue
          }
        }
        runError = String(err.message || e)
        reason = 'error'
        break
      }
    }
    return { fullContent, wireCalls, reason }
  }

  // 迭代一个 async generator，转发 yield 并取 return 值
  async function collect<Y, R>(gen: AsyncGenerator<Y, R>): Promise<{ events: Y[]; value: R }> {
    const events: Y[] = []
    while (true) {
      const it = await gen.next()
      if (it.done) return { events, value: it.value }
      events.push(it.value)
    }
  }

  // §8.2 length 三级恢复：升级 max_tokens → resume 消息 ×3 → 整批标记失败
  async function* recoverFromLength(msgs: LLMMessage[]): AsyncGenerator<ChatEvent, StreamOutcome> {
    const truncatedCalls = (msgs[msgs.length - 1] as { tool_calls?: WireToolCall[] }).tool_calls || []
    let attempt = 0
    while (attempt < 3) {
      if (attempt === 0 && !upgradedMaxTokens && (llmConfig.max_tokens ?? 0) < MAX_OUTPUT_TOKENS) {
        // 一次性升级，仅本次会话首次截断
        upgradedMaxTokens = true
        llmConfig.max_tokens = MAX_OUTPUT_TOKENS
        llm = getLLM(llmConfig)
      } else {
        msgs.push({ role: 'user', content: RESUME_META_PROMPT })
      }
      attempt++
      const outcome = await collect(streamAssistant(msgs))
      for (const ev of outcome.events) yield ev
      const r = outcome.value
      msgs.push({ role: 'assistant', content: r.fullContent, tool_calls: r.wireCalls.length ? r.wireCalls : undefined })
      if (r.reason !== 'length') return r
    }
    // 仍截断：截断消息中的 tool_calls 一律不执行，整批标记失败
    const failedCalls = toBatchCalls(truncatedCalls)
    for (const tc of failedCalls) {
      yield { type: 'tool_start', name: tc.name, args: tc.args }
      yield { type: 'tool_end', name: tc.name, result: TRUNCATED_TOOL_FAILURE, ok: false }
      msgs.push({ role: 'tool', content: TRUNCATED_TOOL_FAILURE, tool_call_id: tc.id })
    }
    return { fullContent: '', wireCalls: [], reason: 'stop' }
  }

  try {
    // §8.4 session 事件仍最先发（保序，防孤儿会话）
    yield { type: 'session', session_id: finalSessionId }

    const resolvedMessage = workspace ? await resolveContextRefs(message, workspace) : message
    const finalSystemPrompt = workspace
      ? systemPrompt +
        `\n\n当前工作空间：${workspace}\n你可以使用以下文件工具操作工作空间内的文件：\n${workspaceToolDesc}\n文件路径使用相对于工作空间根的路径。`
      : systemPrompt

    // §14.2 恢复：config.resume 且存在崩溃遗留 activeTurn → 以其现场为上下文基座继续（不走 LLM 重放）
    let resumeBase: TurnMessage[] | null = null
    if (config.resume) {
      const resumeInfo = getResumeStatus(finalSessionId)
      if (resumeInfo.resumeAvailable) {
        resumeBase = (readSessionFile(finalSessionId).activeTurn?.messages || null) as TurnMessage[] | null
      }
    }

    const messages: LLMMessage[] = resumeBase
      ? [...(resumeBase as LLMMessage[]), { role: 'user', content: resolvedMessage }]
      : [
          { role: 'system', content: finalSystemPrompt },
          ...history.map((m) => m as LLMMessage),
          { role: 'user', content: resolvedMessage },
        ]

    // §14.1 turn 级 save point（始终写入，独立于 memoryMode）
    const persistActive = (): void => {
      saveActiveTurn(finalSessionId, 1, messages as unknown as TurnMessage[])
    }
    const finishTurn = (): void => {
      saveTurn(finalSessionId, 1, messages as unknown as TurnMessage[], [])
    }

    let turnCount = 0
    let aborted = false

    yield { type: 'turn_start' }
    persistActive()

    outer: while (true) {
      // 内层：本轮连续工具调用
      while (true) {
        if (abortSignal.aborted) {
          aborted = true
          finishTurn()
          yield { type: 'turn_end' }
          break outer
        }
        yield* flushPartials()

        // ② 循环顶部压缩检查（Layer 7，§12.1/§12.3）
        if (config.maybeCompact && config.contextWindow) {
          const tokens = estimateTokens(messages, undefined)
          if (tokens > config.contextWindow - CONTEXT_RESERVE_TOKENS) {
            const result = await config.maybeCompact(
              { messages: messages as unknown as TurnMessage[], tokens },
              abortSignal
            )
            if (result) {
              // messages[0] 是 system 消息，压缩结果接在其后（§12.4 附件在尾部）
              messages.splice(1, messages.length - 1, ...(result.messages as unknown as LLMMessage[]))
              saveSummary(finalSessionId, result.summary)
              yield { type: 'compact', summary: result.summary, replaced: result.replaced }
            }
          }
        }

        // ③ 流式 LLM 响应（含 stopReason）
        const outcome = await collect(streamAssistant(messages))
        for (const ev of outcome.events) yield ev
        const { fullContent, wireCalls, reason } = outcome.value
        yield* flushPartials()

        // ④ assistant 消息始终在调用提取前 push（§8.4）
        messages.push({
          role: 'assistant',
          content: fullContent,
          tool_calls: wireCalls.length ? wireCalls : undefined,
        })

        // ④ stopReason 分支
        if (reason === 'aborted') {
          aborted = true
          finishTurn()
          yield { type: 'turn_end' }
          break outer
        }
        if (reason === 'error') {
          finishTurn()
          yield { type: 'turn_end' }
          break outer
        }

        // ⑤ length 三级恢复
        let finalCalls = wireCalls
        if (reason === 'length') {
          const rec = await collect(recoverFromLength(messages))
          for (const ev of rec.events) yield ev
          const r = rec.value
          if (r.reason === 'aborted') {
            aborted = true
            finishTurn()
            yield { type: 'turn_end' }
            break outer
          }
          if (r.reason === 'error') {
            finishTurn()
            yield { type: 'turn_end' }
            break outer
          }
          finalCalls = r.wireCalls
        }

        const batchCalls = toBatchCalls(finalCalls)
        if (!batchCalls.length) break

        // 工具批执行（Layer 2 管道，两段式）：先 prepare（含 §10 权限决策）→ 冲刷权限事件 → 执行
        const preparedBatch = await prepareToolBatch(
          batchCalls,
          { messages: messages as unknown as import('./types').TurnMessage[] },
          { tools: batchTools, beforeToolCall: permissionHook },
          abortSignal
        )
        yield* flushPermissions()
        for (const { call } of preparedBatch) {
          toolNameById.set(call.id, call.name)
          yield { type: 'tool_start', name: call.name, args: call.args }
        }
        const batch = await executePreparedToolBatch(
          preparedBatch,
          { messages: messages as unknown as import('./types').TurnMessage[] },
          { tools: batchTools, beforeToolCall: permissionHook },
          abortSignal,
          (id, chunk) => partialQueue.push({ toolCallId: id, chunk })
        )
        for (const r of batch.results) {
          messages.push({ role: 'tool', content: r.result, tool_call_id: r.toolCallId })
          yield {
            type: 'tool_end',
            name: toolNameById.get(r.toolCallId) || '',
            result: preview(r.result),
            ok: !r.isError,
          }
        }
        yield* flushPartials()
        persistActive()

        if (abortSignal.aborted) {
          aborted = true
          finishTurn()
          yield { type: 'turn_end' }
          break outer
        }
        // ⑥ terminate 语义：批内全部 terminate（§7.2）
        if (batch.terminate) break
      }

      // 内层结束
      turnCount++
      finishTurn()
      yield { type: 'turn_end' }
      if (turnCount >= DEFAULT_MAX_TURNS) {
        runError = 'maxTurns exceeded'
        break outer
      }
      // Phase D 注入 steering/followUp 检查；此处无 → 单轮即毕
      break outer
    }

    // 收尾
    if (aborted) {
      // 用户中止：不落记忆、不报错（前端已停止）
    } else if (runError) {
      console.error('[chat] error:', runError)
      yield { type: 'error', message: runError }
    } else {
      if (memoryMode !== 'off' && assistantReply) {
        const allMsgs: ChatMessage[] = [
          ...history,
          { role: 'user', content: message },
          { role: 'assistant', content: assistantReply },
        ]
        saveMessages(finalSessionId, allMsgs)
      }
      if (assistantReply) {
        recordUsage(
          llmConfig.model || 'unknown',
          llmConfig.provider || 'unknown',
          Math.floor(assistantReply.length / 2),
          Math.floor(message.length / 2),
          Math.floor(assistantReply.length / 2)
        )
        const choices = extractChoices(assistantReply)
        if (choices) {
          yield { type: 'choices', choices }
        }
      }
      yield { type: 'done' }
    }
  } catch (e) {
    console.error('[chat] error:', (e as Error).message)
    yield { type: 'error', message: String((e as Error).message || e) }
  }
}

export { streamChat, resolveContextRefs, extractChoices }
export type { ChatEvent }
export type { ChatConfig }
