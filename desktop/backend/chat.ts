// streamChat 核心：turn-based 双层循环（见 TURN-BASED-LOOP.md §8）
// 零框架：调用 llm.js 的 astream，yield ChatEvent 给 HTTP/IPC 层
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { getLLM } from './models/llm'
import type { LLMMessage, ToolDef as LLMToolDef } from './models/llm'
import { recordUsage, recordSessionUsage, getSessionUsage, loadSessionUsage } from './models/usage'
import type { LLMUsage } from './models/llm'
import type { SessionUsageSummary } from './types'
import { loadAllSkills, matchTriggers, buildSystemPrompt, buildExpertSystemPrompt } from './skills/manager'
import { retrieveExpertWiki } from './experts/launch'
import { buildExpertSkillSupplement } from './experts/skill-supplement'
import type { Skill } from './skills/manager'
import { getExpert, evolveExpert } from './experts/manager'
import { recordExpertUsage } from './experts/training'
import { loadMessages, toUsageInfo } from './store/memory'
import type { ChatMessage } from './store/memory'
import { saveActiveTurn, saveTurn, saveSummary, saveSessionUsage, savePermissionMode, getResumeStatus, readSessionFile } from './store/session'
import { setWorkspace, getAllTools, getToolDescriptions } from './tools/registry'
import { describeWorkspaceDirRef } from './work'
import { getCurrentBrowserUrl } from './tools/web-fetch'
import { prepareToolBatch, executePreparedToolBatch } from './tools/pipeline'
import { createPlanModeTools, defaultPlanAdapter, getSessionPlanState, EXIT_PLAN_MODE_TOOL_NAME } from './tools/plan-mode'
import { createAgentTool } from './tools/agent-tool'
import { createContextTools, formatContextMeter } from './tools/context-tools'
import { setCronExecutor } from './tools/cron'
import { setSkillLLMConfig } from './tools/skill-tool'
import { recallMemories, buildMemoryInjection } from './store/memdir'
import { runTurn, isRetryableError, retryBackoffMs } from './agent'
import type { AgentLoopConfig } from './types'
import { estimateTokens } from './models/tokens'
import { isContextLengthError, applyToolResultBudget } from './store/compaction'
import { createPermissionHook, getPermissionManager } from './permissions'
import { runPostSamplingHooks } from './hooks/postSamplingHooks'
import { runNotaSerial, runNotaWaterfall, runNotaEmit } from './hooks/nota'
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
  /** 专家 id（单一内化专家；设置后忽略 active_skills 与 triggers，不再注入 skill_* 工具） */
  expert_id?: string
  /** 专家自动进化：对话出现错误/纠正信号时，后台用评测门禁尝试进化（需专家已有评测用例） */
  expert_auto_evolve?: boolean
  system_prompt?: string
  memory_mode?: string
  memory_turns?: number
  contextWindow?: number
  /** 上下文管理方式：auto=现有阈值压缩（默认）；model=模型自管（实验，提供 context_view/context_edit，关闭阈值压缩） */
  context_mode?: string
  /** 主对话流式请求的可重试错误最大重试次数（默认 3；0 关闭） */
  max_retries?: number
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

type StopReason = 'stop' | 'length' | 'tool_calls' | 'error' | 'aborted' | 'steered'

// §8.2 固定文案
const RESUME_META_PROMPT =
  'Output token limit hit. Resume directly with the final response, or continue with your tool calls.'
const TRUNCATED_TOOL_FAILURE = '响应达到输出上限，参数可能不完整，请以完整参数重发'
const NOTA_TOOL_DENIED = '工具调用被 Nota hook 拦截'
const MAX_OUTPUT_TOKENS = 65536
const DEFAULT_MAX_TURNS = 100
// 用户纠正/不满信号（触发专家自动进化；是否真的采纳仍由评测门禁决定）
const EXPERT_CORRECTION_RE = /(不对|错了|不是这样|应该是|纠正|重新|重做|别这样|不要这样|不好|修正|改一下)/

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

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve()
      return
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const onAbort = (): void => {
      if (timer) clearTimeout(timer)
      resolve()
    }
    timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, Math.max(0, ms))
    signal.addEventListener('abort', onAbort, { once: true })
  })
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
      if (fs.existsSync(fullPath)) {
        const st = fs.statSync(fullPath)
        if (st.isDirectory()) {
          // 文件夹引用：注入文件夹内文件清单，模型再用 read_file / grep 读取需要的文件
          const desc = describeWorkspaceDirRef(root, relPath)
          result = result.replace(`@file:${relPath}`, desc ?? `[${relPath}] (无法读取)`)
        } else if (st.isFile()) {
          const content = fs.readFileSync(fullPath, 'utf-8')
          result = result.replace(`@file:${relPath}`, `[${relPath}]\n${content}`)
        } else {
          result = result.replace(`@file:${relPath}`, `[${relPath}] (文件不存在)`)
        }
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
  // 专家内化模式：技能是训练数据，内化手册直接注入系统提示；一个会话只认一个专家。
  // 未指定专家时回退旧的多技能模式（active_skills + triggers），保持向后兼容。
  const expertProfile = config.expert_id ? getExpert(String(config.expert_id)) : null
  if (config.expert_id && !expertProfile) {
    console.warn(`[expert] 未找到专家（回退旧技能模式）: ${config.expert_id}`)
  }
  const activeSkillNames = expertProfile ? [] : config.active_skills || []

  // T1.6 技能工具：注入当前 LLM 配置，skill_<name> 工具调用时 fork 子代理复用同一配置
  setSkillLLMConfig({
    provider: config.provider,
    base_url: config.base_url,
    api_key: config.api_key,
    model: config.model,
    temperature: config.temperature,
    max_tokens: config.max_tokens,
  })

  const activeSkills: Skill[] = []
  let modelOverride: string | null = null
  if (expertProfile) {
    modelOverride = expertProfile.model || null
    console.log(
      `[expert] active: ${expertProfile.name} v${expertProfile.version} | internalized ${expertProfile.prompt.length} chars`
    )
  } else {
    // 加载技能 + 匹配 triggers（旧模式：技能作为按需工具，仅未启用专家时生效）
    const allSkills: Skill[] = loadAllSkills()
    const autoActivated = matchTriggers(message, allSkills)
    const mergedNames = [...new Set([...activeSkillNames, ...autoActivated])]
    for (const s of allSkills) {
      if (mergedNames.includes(s.name)) activeSkills.push(s)
    }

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
    for (const s of activeSkills) {
      if (s.model) {
        modelOverride = s.model
        console.log(`[skill] model override: ${s.model} (from ${s.name})`)
        break
      }
    }
  }

  const expertWikiRetrieval = expertProfile
    ? retrieveExpertWiki(expertProfile.id, String(message || ''))
    : { text: '', retrieved: [] as string[] }
  const systemPrompt = expertProfile
    ? buildExpertSystemPrompt(customPrompt, expertProfile) +
      buildExpertSkillSupplement(expertProfile.id) +
      expertWikiRetrieval.text
    : buildSystemPrompt(customPrompt, activeSkills)

  const workspace = config.workspace || ''
  if (workspace) {
    setWorkspace(workspace)
    // 阶段 4 MCP：异步连接 .moe/mcp.json 配置的服务器（幂等,失败仅告警）
    const { ensureMcp } = await import('./tools/mcp')
    void ensureMcp(workspace).catch((e) => console.warn(`[mcp] 初始化失败: ${(e as Error).message}`))
  }
  // 无论有无工作区都装配工具：getAllTools 自动按 needsWorkspace 过滤
  //  - 有工作区：全部工具可见（含 read_file / write_file / grep 等）
  //  - 无工作区：仅非工作区依赖工具可见（web_search / web_fetch / bash / ask_user 等）
  let workspaceTools = getAllTools(workspace || undefined)
  if (expertProfile) {
    // 专家已内化能力：不再派发 skill_* 路由工具（"什么都去找技能" + 每个技能一个工具 schema 的上下文膨胀）
    workspaceTools = workspaceTools.filter((t) => t.category !== 'skill')
  }
  const workspaceToolDesc = getToolDescriptions(workspaceTools)

  const memoryMode = config.memory_mode || 'off'
  // 前端发空 sessionId 时用 UUID 兜底（避免落盘成 sessions/.json 孤儿会话）
  const finalSessionId = sessionId || crypto.randomUUID()

  // T2.5 resume 联动：读会话文件一次，供 usage + permissionMode 恢复（崩溃现场保持原权限模式）
  const diskFileForResume = config.resume ? readSessionFile(finalSessionId) : null

  // T1.2 会话级用量：内存有则沿用；否则从会话文件恢复（sessionId 不匹配自动清零，防串号）
  let sessionUsage = getSessionUsage(finalSessionId)
  if (!sessionUsage) {
    sessionUsage = loadSessionUsage(finalSessionId, (diskFileForResume ?? readSessionFile(finalSessionId)).usage)
  }

  // T2.5 权限模式恢复联动：resume 时从会话文件还原（保持原会话权限模式，不依赖前端状态）；
  // 非 resume 用 config.permission_mode（前端传的）。始终持久化当前权限模式到会话文件（重放取最后一条）
  let effectivePermissionMode = (config.permission_mode as PermissionMode) || 'default'
  if (config.resume && diskFileForResume?.permissionMode) {
    effectivePermissionMode = diskFileForResume.permissionMode as PermissionMode
  }
  savePermissionMode(finalSessionId, effectivePermissionMode)

  // 单次 LLM 调用真实用量 → 记账（累计到内存，收尾统一落盘）；未知 usage 按字符估算兜底
  function accUsage(model: string, u?: LLMUsage, fallbackContent?: string): void {
    if (u && (u.promptTokens > 0 || u.completionTokens > 0)) {
      sessionUsage = recordSessionUsage(finalSessionId, model, u)
    } else if (fallbackContent) {
      sessionUsage = recordSessionUsage(finalSessionId, model, {
        promptTokens: 0,
        completionTokens: Math.floor(fallbackContent.length / 2),
      })
    }
  }

  // §11 Layer 6 plan mode：会话级状态 + 两工具注入（权限模式经 modeRef 动态切换）
  // T2.6 resume 联动：resume=true 时从磁盘恢复 planFile/planContent（active 不恢复，避免误入只读）
  // T2.6 adapter 注入 permissionManager：exit_plan_mode 通过后批量写 allowedPrompts 为 allow 规则 source:'plan'
  const planState = getSessionPlanState(finalSessionId, effectivePermissionMode, {
    resume: !!config.resume,
  })
  const planAdapter = defaultPlanAdapter(finalSessionId, planState, undefined, {
    permissionManager: config.permissions || getPermissionManager(),
  })
  const planTools = createPlanModeTools(planAdapter, planState)
  // T2.6 回填 compactor 的 getActivePlan：压缩后 plan 重注入用（chat-config 装配时 planState 尚未创建，
  // 故用延迟闭包从 planState 读取最新 planContent）
  ;(config as ChatConfig & { __getActivePlanForCompactor?: () => { content: string; file: string } | null }).__getActivePlanForCompactor =
    () => (planState.planContent && planState.planFile ? { content: planState.planContent, file: planState.planFile } : null)
  // T2.2 回填 getActiveSkills：从 chat.ts 内的 activeSkills 闭包读（含 frontmatter description）
  ;(config as ChatConfig & { __getActiveSkillsForCompactor?: () => Array<{ name: string; description: string }> }).__getActiveSkillsForCompactor =
    () => activeSkills.map((s) => ({ name: s.name, description: s.description || '' }))
  // T2.2 回填 getRecentFiles：从历史 + 当前轮 messages 提取 @file: 引用，去重保留顺序，取最近 5 个
  // 用空占位，下方 history 装配后用 setRecentFilesProvider 真正注入读取闭包（避免 TDZ）
  ;(config as ChatConfig & { __getRecentFilesForCompactor?: () => string[] }).__getRecentFilesForCompactor =
    () => []

  let history: ChatMessage[] = []
  if (memoryMode !== 'off') {
    history = loadMessages(finalSessionId)
    // T0.5 memory_turns 生效：只保留最近 N 轮（按 user 消息切分），超出的轮数不进上下文
    const turns = Math.max(1, config.memory_turns ?? 20)
    const userIdx = history
      .map((m, i) => (m.role === 'user' ? i : -1))
      .filter((i) => i >= 0)
    if (userIdx.length > turns) history = history.slice(userIdx[userIdx.length - turns])
  }
  // T2.2 history 装配后回填真正实现：从 history 提取 @file: 引用路径
  ;(config as ChatConfig & { __getRecentFilesForCompactor?: () => string[] }).__getRecentFilesForCompactor =
    () => {
      const recent: string[] = []
      const seen = new Set<string>()
      const pattern = /@file:([^\s]+)/g
      for (const m of history) {
        const text = typeof m.content === 'string' ? m.content : ''
        let match: RegExpExecArray | null
        while ((match = pattern.exec(text)) !== null) {
          if (!seen.has(match[1])) {
            seen.add(match[1])
            recent.push(match[1])
          }
        }
      }
      return recent.slice(-5) // 最近 5 个文件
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
  // §13 Layer 8 子 agent：父工具集（不含 agent 自身）闭包注入，避免无限递归；
  // 压缩器透传：子代理长循环复用父 compactor（挂载点 agent.ts §②）
  const agentTool = createAgentTool({
    llm: llmConfig,
    tools: baseBatchTools,
    workspace,
    maybeCompact: config.maybeCompact,
    contextWindow: config.contextWindow,
  })
  const modelManagedContext = String(config.context_mode || 'auto') === 'model'
  let activeMessages: LLMMessage[] | null = null
  const contextTools = modelManagedContext
    ? createContextTools({
        getMessages: () => activeMessages || [],
        getContextWindow: () => config.contextWindow,
      })
    : []
  const batchTools = [...baseBatchTools, ...contextTools, agentTool]
  const toolDefs = batchTools as unknown as LLMToolDef[]
  const abortSignal = signal || new AbortController().signal
  let upgradedMaxTokens = false
  let llmRounds = 0
  let lastCallUsage: LLMUsage | undefined
  const streamStartedAt = Date.now()

  // 专家自动进化（后台、不阻塞当前流）：仅在出现错误或用户纠正信号时触发，
  // 且必须已有评测用例（无用例不做无门禁的自动改提示词）；结果写入 evolutionLog。
  const maybeAutoEvolve = (reason: string): void => {
    if (!expertProfile || !config.expert_auto_evolve) return
    if (!expertProfile.cases?.length) {
      console.log(`[expert] auto-evolve skipped (no eval cases): ${reason}`)
      return
    }
    if (!config.provider || !llmConfig.model) return
    void evolveExpert(expertProfile.id, {
      llm: {
        provider: config.provider,
        base_url: config.base_url,
        api_key: config.api_key,
        model: llmConfig.model,
        temperature: config.temperature,
      },
      sessionId: finalSessionId,
    })
      .then((r) => {
        console.log(
          `[expert] auto-evolve (${reason}): applied=${r.applied} reason=${r.reason}${
            r.total ? ` score=${r.candidatePassed}/${r.total} vs ${r.currentPassed}/${r.total}` : ''
          }`
        )
      })
      .catch((e) => console.warn('[expert] auto-evolve failed:', (e as Error).message))
  }

  // §10 Layer 5 权限：permission_request 事件先入队，在 yield 点整体冲刷（先弹窗后执行）
  const permissionQueue: ChatEvent[] = []
  function* flushPermissions(): Generator<ChatEvent> {
    while (permissionQueue.length) yield permissionQueue.shift()!
  }
  const basePermissionHook =
    config.permissions || config.permission_mode
      ? createPermissionHook(config.permissions || getPermissionManager(), {
          mode: effectivePermissionMode,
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
      maybeCompact: config.maybeCompact,
      contextWindow: config.contextWindow,
    }
    void runTurn(subConfig, new AbortController().signal, () => {}).catch((e) => {
      console.warn('[cron] job failed:', (e as Error).message)
    })
  })

  let assistantReply = ''
  // T1.3：轮计数提升到 streamAssistant 闭包外（hook ctx 需要）
  let turnCount = 0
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

  // P2-1 steer 流式插话：传输层通过 config.__steerChat 注册插话入口（POST /api/steer → 此闭包）。
  // 采样中（token 级检查点）入队消息 → 本轮立即打断，partial 保留 + 插话注入 → 继续采样
  const steerQueue: TurnMessage[] = []
  ;(config as ChatConfig & { __steerChat?: (text: string) => boolean }).__steerChat = (text: string) => {
    const t = String(text || '').trim()
    if (!t) return false
    steerQueue.push({ role: 'user', content: t })
    return true
  }

  // 单次 LLM 流式响应（token 转发 + 完整结果/stopReason 返回）
  // §12.3 反应式压缩：413/prompt-too-long → 强压上下文后重试一次
  let reactiveCompacted = false
  async function* streamAssistant(msgs: LLMMessage[]): AsyncGenerator<ChatEvent, StreamOutcome> {
    let fullContent = ''
    let wireCalls: WireToolCall[] = []
    let reason: StopReason = 'stop'
    const replyStart = assistantReply.length
    const maxRetries =
      typeof config.max_retries === 'number' && Number.isFinite(config.max_retries)
        ? Math.max(0, Math.min(10, Math.trunc(config.max_retries)))
        : 3
    let retryAttempt = 0
    for (;;) {
      let attemptContent = ''
      let attemptCalls: WireToolCall[] = []
      let attemptReason: StopReason = 'stop'
      try {
        for await (const event of llm.astream(msgs, toolDefs, abortSignal)) {
          // P2-1 采样中打断：steer 队列非空 → 立即停止本轮采样（partial 文本保留，
          // 未完成 tool_calls 丢弃；for await break 会取消底层 fetch 流）
          if (steerQueue.length) {
            attemptReason = 'steered'
            break
          }
          if (event.type === 'token') {
            attemptContent += event.content
            assistantReply += event.content
            yield { type: 'token', content: event.content }
          } else if (event.type === 'complete') {
            attemptContent = event.content || attemptContent
            attemptCalls = toWireCalls(event.tool_calls || [])
            attemptReason = event.stopReason
            // T1.2：每轮 LLM 响应真实 usage 记账（error 前的 partial 轮也会在异常路径兜底）
            if (event.usage) {
              accUsage(llmConfig.model || 'unknown', event.usage, attemptContent)
              lastCallUsage = event.usage
            }
            // T1.3：每次采样完成触发 post-sampling hooks（记忆提取/摘要/审计等副动作解耦出口）
            await runPostSamplingHooks(
              {
                sessionId: finalSessionId,
                model: llmConfig.model || 'unknown',
                messages: msgs as unknown as TurnMessage[],
                assistantMessage: {
                  role: 'assistant',
                  content: attemptContent,
                  tool_calls: attemptCalls.length ? attemptCalls : undefined,
                } as unknown as TurnMessage,
                stopReason: attemptReason,
                usage: event.usage,
                turnCount: turnCount + 1,
              },
              abortSignal
            )
          }
        }
        fullContent = attemptContent
        wireCalls = attemptCalls
        reason = attemptReason
        break
      } catch (e) {
        if (abortSignal.aborted) {
          fullContent = attemptContent
          wireCalls = attemptCalls
          reason = 'aborted'
          break
        }
        const err = e as Error & { retryAfterMs?: number }
        if (!reactiveCompacted && config.maybeCompact && isContextLengthError(err)) {
          const result = await config.maybeCompact(
            { messages: msgs as unknown as TurnMessage[], tokens: Number.MAX_SAFE_INTEGER },
            abortSignal
          )
          if (result) {
            reactiveCompacted = true
            msgs.splice(1, msgs.length - 1, ...(result.messages as unknown as LLMMessage[]))
            const discardedChars = Math.max(0, assistantReply.length - replyStart)
            if (discardedChars > 0) {
              assistantReply = assistantReply.slice(0, replyStart)
              yield {
                type: 'retry',
                attempt: 0,
                delay_ms: 0,
                reason: 'context length exceeded; compacted and retrying',
                keep_chars: replyStart,
                discarded_chars: discardedChars,
              }
            }
            continue
          }
        }
        // 主对话网络重试：可重试错误按指数退避 + 抖动；优先尊重服务端 Retry-After（上限 120s）。
        // 已经流出的部分内容会回滚（assistantReply 截回 replyStart），并通知前端截回 keep_chars，
        // 下一轮从干净上下文重新请求；已经完成的工具结果不受影响。
        if (isRetryableError(err) && retryAttempt < maxRetries) {
          retryAttempt += 1
          const discardedChars = Math.max(0, assistantReply.length - replyStart)
          assistantReply = assistantReply.slice(0, replyStart)
          const serverWait = Math.min(Math.max(0, err.retryAfterMs ?? 0), 120_000)
          const delay = Math.max(retryBackoffMs(retryAttempt), serverWait)
          yield {
            type: 'retry',
            attempt: retryAttempt,
            delay_ms: delay,
            reason: String(err.message || e).slice(0, 300),
            keep_chars: replyStart,
            discarded_chars: discardedChars,
          }
          await sleepAbortable(delay, abortSignal)
          if (abortSignal.aborted) {
            reason = 'aborted'
            break
          }
          continue
        }
        fullContent = attemptContent
        wireCalls = attemptCalls
        runError = String(err.message || e)
        reason = 'error'
        // T1.2 兜底：无 usage 事件但已有产出时按字符估算记账
        if (fullContent) accUsage(llmConfig.model || 'unknown', undefined, fullContent)
        break
      }
    }
    return { fullContent, wireCalls, reason }
  }

  async function* forward<Y, R>(gen: AsyncGenerator<Y, R>): AsyncGenerator<Y, R> {
    while (true) {
      const it = await gen.next()
      if (it.done) return it.value
      yield it.value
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
      const r = yield* forward(streamAssistant(msgs))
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

    let resolvedMessage = workspace ? await resolveContextRefs(message, workspace) : message
    // Nota：用户消息提交触点（waterfall：hook 可改写消息文本，改写结果进入召回/上下文组装）
    resolvedMessage = await runNotaWaterfall(
      'user_prompt_submit',
      resolvedMessage,
      { sessionId: finalSessionId, original: message },
      abortSignal
    )
    // T2.1 选择性召回：memory_mode=summary 时从记忆库索引用 LLM 选 ≤5 条注入（失败降级为空，不阻塞）
    let memoryInjection = ''
    if (memoryMode === 'summary') {
      try {
        const recalled = await recallMemories(
          resolvedMessage,
          { provider: llmConfig.provider, base_url: llmConfig.base_url, api_key: llmConfig.api_key, model: llmConfig.model },
          abortSignal
        )
        memoryInjection = buildMemoryInjection(recalled)
        if (recalled.length) console.log(`[memory] recalled ${recalled.length} memories`)
      } catch {
        /* 召回失败不影响主流程 */
      }
    }
    const toolInjection = workspace
      ? `\n\n当前工作空间：${workspace}\n你可以使用以下工具：\n${workspaceToolDesc}\n文件路径使用相对于工作空间根的路径。`
      : `\n\n你可以使用以下工具：\n${workspaceToolDesc}`
    // 内置浏览器当前页面锚点：让模型明确知道"当前页面"是哪个 URL，避免凭对话记忆瞎答
    const curUrl = getCurrentBrowserUrl()
    const browserAnchor = curUrl
      ? `\n内置浏览器当前展示页面的 URL 是：${curUrl}（若用户提到"当前页面/这个页面/此页面"，就是指这一页）`
      : '\n内置浏览器当前没有打开页面（若用户要求分析"当前页面"，需先用 open_browser 打开再分析）。'
    // 通用工具使用规则：确保"打开/浏览网页"与"分析当前页面"稳定走工具（而非仅文字回复）
    const toolUseRules =
      '\n\n工具使用规则：' +
      '1) 当用户要求 打开/浏览/查看/访问 某个网页或网站、或输入网址时，你必须调用 open_browser 工具在内置浏览器面板展示该网页，不要只回复文字提示。' +
      '"打开XX网站"与"用XX写作/创作"是两回事：前者是让浏览器展示该网站页面，必须给 open_browser 传一个真实、完整的网址。' +
      '若你记不清某个网站的确切域名，先用 web_search 搜索其官方网址，再调用 open_browser，绝不要编造或拼凑残缺网址。' +
      '把用户给的网址或网站首页网址【原样】传给 open_browser，不要自行添加 ?force_mobile、?from 等多余参数，也不要改动域名。' +
      '2) 当用户要求 查看/分析/读取/总结 内置浏览器里的"当前页面/这个页面/此页面"时，你必须调用 web_fetch 工具并【省略 url 参数】（它会抓取内置浏览器当前展示的页面）来查看页面内容，并基于抓取到的真实文本作答；禁止凭对话记忆或猜测凭空总结页面内容。'
    const contextModeInjection = modelManagedContext
      ? '\n\n上下文自管模式（实验）已开启：你可以用 context_view 查看当前上下文消息编号（从 1 开始、不含 system），再用 context_edit 删除或替换旧的 user/assistant/tool 消息（replace 会用一条摘要消息替代区间）。不要编辑 system。若编辑破坏 assistant tool_call 与 tool 结果的配对会被拒绝且不修改。阈值自动压缩已关闭，仅在上下文超限报错时兜底压缩一次；请优先保留任务目标、关键结论和最近工具结果。'
      : ''
    const finalSystemPrompt =
      systemPrompt + toolInjection + browserAnchor + toolUseRules + memoryInjection + contextModeInjection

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

    activeMessages = messages
    const appendContextMeter = (): void => {
      if (!activeMessages) return
      const last = activeMessages[activeMessages.length - 1]
      if (!last || last.role !== 'tool') return
      if (String(last.content || '').includes('[context-meter]')) return
      const contextTokens = estimateTokens(
        activeMessages as unknown as Array<{ content?: string }>
      )
      last.content =
        String(last.content || '') +
        '\n\n' +
        formatContextMeter({
          round: llmRounds,
          contextTokens,
          contextWindow: config.contextWindow,
          sessionRequests: sessionUsage?.requests,
          inputTokens: sessionUsage?.inputTokens,
          outputTokens: sessionUsage?.outputTokens,
          lastPromptTokens: lastCallUsage?.promptTokens,
          costUsd: sessionUsage?.costUsd,
          elapsedMs: Date.now() - streamStartedAt,
          modelManaged: modelManagedContext,
        })
    }

    // P1-6 KV cache 前缀回填：压缩请求前缀 = system + 保留 tail（与压缩后主请求一致，
    // OpenAI 兼容提供商按前缀自动命中 prompt cache；仅装配压缩器时消费）
    ;(config as ChatConfig & {
      __getPrefixForCompactor?: (msgs: TurnMessage[], cutPoint: number) => TurnMessage[]
    }).__getPrefixForCompactor = (msgs, cutPoint) => [
      ...msgs.slice(0, 1),
      ...msgs.slice(cutPoint),
    ]

    // §14.1 turn 级 save point（始终写入，独立于 memoryMode）
    const persistActive = (): void => {
      saveActiveTurn(finalSessionId, 1, messages as unknown as TurnMessage[])
    }
    const finishTurn = (): void => {
      // T2.5：turn 事件只存对话历史（user/assistant/tool_calls/tool_result），system 每次重建不进 turn；
      // saveActiveTurn 仍存完整 messages（含 system）供崩溃恢复（resume 路径用 activeTurn.messages 作基座）
      const turnMsgs = messages[0]?.role === 'system' ? messages.slice(1) : messages
      saveTurn(finalSessionId, 1, turnMsgs as unknown as TurnMessage[], [])
    }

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

        // ② 发送前工具结果预算裁剪（P1-1，先于压缩：让压缩看到更小的上下文）
        applyToolResultBudget(messages as unknown as TurnMessage[])

        // ② 循环顶部压缩检查（Layer 7，§12.1/§12.3）
        // T2.2a 移除外层门限：三层决策集中在 maybeCompact 内部（50% micro / 80% auto）
        if (!modelManagedContext && config.maybeCompact && config.contextWindow) {
          // Nota：压缩前触点（serial deny → 跳过本次压缩检查）
          const notaCompact = await runNotaSerial(
            'pre_compact',
            { sessionId: finalSessionId, messages: messages as unknown as TurnMessage[] },
            abortSignal
          )
          if (notaCompact === 'allow') {
            const tokens = estimateTokens(messages, undefined)
            const result = await config.maybeCompact(
              { messages: messages as unknown as TurnMessage[], tokens },
              abortSignal
            )
            if (result) {
              // messages[0] 是 system 消息，压缩结果接在其后（§12.4 附件在尾部）
              messages.splice(1, messages.length - 1, ...(result.messages as unknown as LLMMessage[]))
              // T2.2b micro 轮无摘要，不写空摘要文件
              if (result.tier !== 'micro') saveSummary(finalSessionId, result.summary)
              yield { type: 'compact', summary: result.summary, replaced: result.replaced, tier: result.tier }
              // Nota：压缩后触点（emit 通知）
              await runNotaEmit(
                'post_compact',
                { sessionId: finalSessionId, summary: result.summary, replaced: result.replaced, tier: result.tier },
                abortSignal
              )
            }
          }
        }

        // Nota：采样前触点（waterfall：hook 可原地改 ctx.messages，或返回 content 追加一条 user 消息）
        const notaPreSampling = await runNotaWaterfall(
          'pre_sampling',
          '',
          { sessionId: finalSessionId, messages: messages as unknown as TurnMessage[] },
          abortSignal
        )
        if (notaPreSampling) {
          messages.push({ role: 'user', content: notaPreSampling })
        }

        // ③ 流式 LLM 响应（含 stopReason）
        llmRounds += 1
        const outcome = yield* forward(streamAssistant(messages))
        const { fullContent, wireCalls, reason } = outcome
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
        // P2-1 插话打断：保留 partial 输出（④ 已 push），注入插话消息后继续采样
        if (reason === 'steered') {
          const steered = steerQueue.splice(0, steerQueue.length)
          messages.push(...(steered as unknown as LLMMessage[]))
          yield { type: 'steer', content: steered.map((m) => String(m.content || '')).join('\n') }
          continue
        }

        // ⑤ length 三级恢复
        let finalCalls = wireCalls
        if (reason === 'length') {
          const r = yield* forward(recoverFromLength(messages))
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
          // P2-1 恢复轮内被打断：partial 已由 recoverFromLength push，注入插话后继续采样
          if (r.reason === 'steered') {
            const steered = steerQueue.splice(0, steerQueue.length)
            messages.push(...(steered as unknown as LLMMessage[]))
            yield { type: 'steer', content: steered.map((m) => String(m.content || '')).join('\n') }
            continue
          }
          finalCalls = r.wireCalls
        }

        const batchCalls = toBatchCalls(finalCalls)
        if (!batchCalls.length) break

        // Nota：工具执行前触点（serial 决策链，先于权限链；deny → 拦截为失败结果）
        const notaDenied = new Set<ToolCallArg>()
        for (const tc of batchCalls) {
          const notaDecision = await runNotaSerial(
            'tool_pre_execute',
            { sessionId: finalSessionId, tool: tc.name, args: tc.args, messages: messages as unknown as TurnMessage[] },
            abortSignal
          )
          if (notaDecision === 'deny') notaDenied.add(tc)
        }
        for (const tc of batchCalls) {
          if (notaDenied.has(tc)) {
            yield { type: 'tool_start', name: tc.name, args: tc.args }
            yield { type: 'tool_end', name: tc.name, result: NOTA_TOOL_DENIED, ok: false }
            messages.push({ role: 'tool', content: NOTA_TOOL_DENIED, tool_call_id: tc.id })
          }
        }
        const allowedCalls = batchCalls.filter((tc) => !notaDenied.has(tc))
        if (!allowedCalls.length) {
          appendContextMeter()
          continue
        }

        // 工具批执行（Layer 2 管道，两段式）：先 prepare（含 §10 权限决策）→ 冲刷权限事件 → 执行
        const preparedBatch = await prepareToolBatch(
          allowedCalls,
          { messages: messages as unknown as import('./types').TurnMessage[] },
          { tools: batchTools, beforeToolCall: permissionHook },
          abortSignal
        )
        yield* flushPermissions()
        // P1-3 副作用前 checkpoint：权限已批准、工具即将执行，落盘现场（崩溃恢复基座
        // = activeTurn.messages；执行后 persistActive 更新为含结果的新现场）
        persistActive()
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
        appendContextMeter()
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
    // T1.2：无论正常/错误/中止，会话级用量一律落盘（内存累计的都要持久化）
    // 训练层：记录本次使用（输入/输出/结果/纠正信号），供后续自训练
    if (expertProfile && !aborted) {
      const corrected = EXPERT_CORRECTION_RE.test(message)
      try {
        recordExpertUsage(expertProfile.id, {
          source: 'chat',
          outcome: runError ? 'fail' : corrected ? 'corrected' : 'success',
          input: String(message || ''),
          output: String(assistantReply || ''),
          feedback: corrected ? '用户纠正信号' : undefined,
          sessionId: finalSessionId,
          retrieved: expertWikiRetrieval.retrieved,
        })
      } catch (_e) {
        /* 使用记录失败不影响主流程 */
      }
    }
    if (sessionUsage) {
      saveSessionUsage(finalSessionId, sessionUsage)
    }
    if (aborted) {
      // 用户中止：不落记忆、不报错（前端已停止）
    } else if (runError) {
      console.error('[chat] error:', runError)
      yield { type: 'error', message: runError }
      maybeAutoEvolve('error')
    } else {
      // T2.5：收尾不再 saveMessages 原子重写覆盖——saveTurn 已 append 完整 turn 事件
      // （含 tool_calls / tool_result 工具痕迹，过滤首条 system）；旧版 saveMessages 会把
      // turn 事件覆盖成单条 n=1 且只含 user/assistant 文本，工具痕迹丢失（T1.4 已知限制根源）。
      // saveMessages 仍保留为"全量替换"工具，用于导入（router.ts）/ 压缩（applyCompression）场景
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
      if (EXPERT_CORRECTION_RE.test(message)) maybeAutoEvolve('user-correction')
      yield { type: 'done', usage: sessionUsage ? toUsageInfo(sessionUsage) : undefined }
    }
  } catch (e) {
    console.error('[chat] error:', (e as Error).message)
    yield { type: 'error', message: String((e as Error).message || e) }
  }
}

export { streamChat, resolveContextRefs, extractChoices }
export type { ChatEvent }
export type { ChatConfig }
