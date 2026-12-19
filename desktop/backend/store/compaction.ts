// Layer 7 — 上下文压缩（见 TURN-BASED-LOOP.md §12）
// 循环顶部触发：token 估算超过 contextWindow − 16K reserve 时，
// 把历史消息摘要成固定结构注入 boundary 消息，并恢复附件（@file 重新读取）。
// 失败熔断：连续 3 次压缩失败 → 停止自动压缩（§12.3）
import fs from 'fs'
import path from 'path'
import { getLLM } from '../models/llm'
import type { LLMMessage } from '../models/llm'
import { getProviderInfo } from '../models/providers'
import type { CompactionResult, TurnMessage } from '../types'

export const CONTEXT_RESERVE_TOKENS = 16_384
export const KEEP_TAIL_TOKENS = 20_480
export const SUMMARY_MAX_TOKENS = 4_096
export const MAX_COMPACTION_FAILURES = 3
const PER_MESSAGE_CAP = 4_000
const ATTACHMENT_LINE_CAP = 200
const ATTACHMENT_TOTAL_CAP = 32_768
// T2.2 三层压缩阈值：micro 50% 余量触发，auto 80% 余量触发（即 20% 余量才强制 LLM 压缩）
// 余量 = contextWindow - tokens；tokens 越大、余量越小
export const MICRO_COMPACT_THRESHOLD_RATIO = 0.5 // tokens > contextWindow * 0.5 → 触发 micro
export const AUTO_COMPACT_THRESHOLD_RATIO = 0.8 // tokens > contextWindow * 0.8 → 触发 auto
// T2.2 microCompact 保留最近 N 组 tool_result（按 tool_call_id 分组）
export const MICRO_KEEP_TOOL_GROUPS = 4
// T2.2 重注入 token 预算（plan 4K / recentFiles 8K / skills 2K / 总计 ≤14K，留 2K 给边界）
export const INJECTION_PLAN_BUDGET = 4_096
export const INJECTION_FILES_BUDGET = 8_192
export const INJECTION_SKILLS_BUDGET = 2_048
// P1-1 发送前工具结果预算裁剪（对齐 Claude Code applyToolResultBudget）：
// 单条 tool 结果字符预算，超出在请求前替换为占位（防止单次工具输出撑爆上下文）
export const TOOL_RESULT_BUDGET_CHARS = 12_000

/**
 * P1-1 发送前工具结果预算裁剪：每轮 LLM 请求前（压缩检查之前）调用，
 * 把超大 tool 结果替换为短占位。原地修改（与 microCompact 相同语义：
 * 上下文裁剪会反映到 JSONL 落盘）。占位文本短小，不会二次触发。
 */
export function applyToolResultBudget(messages: TurnMessage[]): number {
  let replaced = 0
  for (const m of messages) {
    if (m.role === 'tool' && typeof m.content === 'string' && m.content.length > TOOL_RESULT_BUDGET_CHARS) {
      const origLen = m.content.length
      m.content = `[Truncated: tool result, ${origLen} chars]`
      replaced++
    }
  }
  return replaced
}

// §12.2 摘要格式：固定五段结构（参照 pi SUMMARIZATION_PROMPT）
export const SUMMARIZATION_PROMPT = `Summarize the conversation below into a concise, information-dense recap for continuing the work. Keep exact file paths, function signatures and identifiers. The recap MUST use exactly this format:

## Goal
## Progress
## Key Decisions
## Critical Context
## Next Steps

Conversation:
`

export const UPDATE_SUMMARIZATION_PROMPT = `You maintain a running summary of a long conversation. Merge the PREVIOUS SUMMARY with the NEW MESSAGES below. Do not rewrite from scratch — only incorporate genuinely new information, and keep exact file paths and identifiers. Output the updated recap in the SAME format:

## Goal
## Progress
## Key Decisions
## Critical Context
## Next Steps

PREVIOUS SUMMARY:
`

const CONTEXT_ERROR_RE =
  /413|prompt.*too long|maximum context|context length|context_window_too_large|too many tokens|input.*too large|exceeds?.*(max|context)|token limit/i

export function isContextLengthError(err: unknown): boolean {
  const msg = String((err as Error)?.message || err || '')
  return CONTEXT_ERROR_RE.test(msg)
}

// §12.3 contextWindow 解析：config 按模型覆盖 → providers.ts context_window → 类别默认
// 类别默认：Anthropic 格式 200K、本地 32K、其余 OpenAI 兼容 128K
export function resolveContextWindow(
  provider: string,
  model: string,
  override?: Record<string, number> | number
): number {
  if (typeof override === 'number' && override > 0) return override
  if (override && typeof override === 'object') {
    if (typeof override[model] === 'number' && override[model] > 0) return override[model]
    if (typeof override['*'] === 'number' && override['*'] > 0) return override['*']
  }
  const info = getProviderInfo(provider)
  if (info && typeof info.context_window === 'number' && info.context_window > 0) {
    return info.context_window
  }
  if (provider === 'ollama' || info?.category === 'local') return 32_000
  if (info?.api_format === 'anthropic') return 200_000
  return 128_000
}

/**
 * 切点查找：从尾部反向累计 token（字符数/4），超过 keepTokens 处切开；
 * tool 消息不能作为保留段的开头（须与其 assistant tool_calls 配对，§12.1），
 * 因此切点落在 tool 上时继续前移，把 tool 并入摘要侧。
 */
export function findCutPoint(messages: TurnMessage[], keepTokens: number = KEEP_TAIL_TOKENS): number {
  const len = messages.length
  if (len < 2) return 0
  let acc = 0
  let cut = 0
  for (let i = len - 1; i >= 1; i--) {
    acc += Math.max(1, Math.ceil((messages[i].content || '').length / 4))
    if (acc >= keepTokens) {
      cut = i
      break
    }
  }
  while (cut < len && messages[cut].role === 'tool') cut++
  if (cut >= len) cut = len - 1
  if (cut <= 0) return 0
  return cut
}

/**
 * T2.2 microCompact：无 LLM 轻量压缩。
 * 扫描 messages，对 role='tool' 按 tool_call_id 分组，保留最近 N 组（默认 4），
 * 更早的 tool_result 体替换为 `[Truncated: tool <name> result, <chars> chars]` 占位。
 * 不删除 user/assistant，不调用 LLM；返回新数组（不修改原数组）。
 *
 * 与 autoCompact 的关系：autoCompact 调 LLM 把前 N 条压成摘要；
 * microCompact 只丢工具结果体，保留对话文本结构。两者可叠加——
 * 循环顶部先 micro 再 auto，让 auto 摘要时已被 micro 减负。
 */
export function microCompact(
  messages: TurnMessage[],
  keepGroups: number = MICRO_KEEP_TOOL_GROUPS
): { messages: TurnMessage[]; replaced: number } {
  if (messages.length === 0) return { messages: [...messages], replaced: 0 }
  // 收集所有 tool_call_id（按出现顺序），取最近 N 个作为保留集
  const toolIds: string[] = []
  for (const m of messages) {
    if (m.role === 'tool' && m.tool_call_id) toolIds.push(m.tool_call_id)
  }
  if (toolIds.length <= keepGroups) {
    return { messages: [...messages], replaced: 0 }
  }
  const keepSet = new Set(toolIds.slice(-keepGroups))
  // 扫描替换：对 role='tool' 且 tool_call_id 不在保留集的消息，content 换占位
  let replaced = 0
  // 同步查 tool_call_id → 工具名映射（从对应 assistant tool_calls 里反查）
  const idToName = new Map<string, string>()
  for (const m of messages) {
    if (m.role === 'assistant' && m.tool_calls) {
      for (const tc of m.tool_calls) {
        if (tc.id) idToName.set(tc.id, tc.name)
      }
    }
  }
  const out: TurnMessage[] = messages.map((m) => {
    if (m.role === 'tool' && m.tool_call_id && !keepSet.has(m.tool_call_id)) {
      const origLen = (m.content || '').length
      const name = idToName.get(m.tool_call_id) || 'unknown'
      replaced++
      return {
        ...m,
        content: `[Truncated: tool ${name} result, ${origLen} chars]`,
      }
    }
    return m
  })
  return { messages: out, replaced }
}

// 序列化消息供摘要 LLM 阅读（每条截断到 PER_MESSAGE_CAP 字符）
function serializeForSummary(messages: TurnMessage[]): string {
  const lines: string[] = []
  for (const m of messages) {
    let body = m.content || ''
    if (body.length > PER_MESSAGE_CAP) body = body.slice(0, PER_MESSAGE_CAP) + '\n...(truncated)'
    if (m.role === 'user') {
      lines.push('=== user ===\n' + body)
    } else if (m.role === 'assistant') {
      let text = '=== assistant ===\n' + body
      if (m.tool_calls && m.tool_calls.length) {
        text +=
          '\n[tool_calls] ' +
          m.tool_calls.map((t) => `${t.name}(${JSON.stringify(t.args)})`).join('; ')
      }
      lines.push(text)
    } else {
      lines.push(`=== tool result (${m.tool_call_id || '?'}) ===\n` + body)
    }
  }
  return lines.join('\n')
}

// §12.4 附件恢复：重新读取被摘要消息中 @file: 引用的文件内容
export async function collectFileAttachments(
  summarized: TurnMessage[],
  workspace: string
): Promise<string> {
  const pattern = /@file:([^\s]+)/g
  const refs = new Set<string>()
  for (const m of summarized) {
    const text = m.content || ''
    let match: RegExpExecArray | null
    while ((match = pattern.exec(text)) !== null) refs.add(match[1])
  }
  if (!refs.size) return ''
  const roots = workspace ? [path.resolve(workspace), process.cwd()] : [process.cwd()]
  const chunks: string[] = []
  let total = 0
  for (const relPath of refs) {
    if (total >= ATTACHMENT_TOTAL_CAP) break
    let found = ''
    for (const root of roots) {
      const full = path.resolve(root, relPath)
      // 防路径穿越：@file: 引用可能来自不可信内容（如 web_fetch 结果），
      // 解析后必须仍在 root 内，否则可读取任意本地文件并注入 LLM 上下文（外泄风险）
      if (full !== root && !full.startsWith(root + path.sep)) continue
      if (fs.existsSync(full) && fs.statSync(full).isFile()) {
        try {
          const content = fs.readFileSync(full, 'utf-8')
          const lines = content.split('\n').slice(0, ATTACHMENT_LINE_CAP)
          found = `[${relPath}]\n${lines.join('\n')}`
          break
        } catch (_e) {
          found = ''
        }
      }
    }
    if (found) {
      const capped = found.slice(0, ATTACHMENT_TOTAL_CAP - total)
      chunks.push(capped)
      total += capped.length
    }
  }
  if (!chunks.length) return ''
  return `## Attachments restored (files re-read after compaction)\n\n${chunks.join('\n\n')}`
}

export interface CompactorOptions {
  provider: string
  base_url?: string
  api_key?: string
  model: string
  temperature?: number
  contextWindow: number
  workspace?: string
  keepTokens?: number
  maxFailures?: number
  onError?: (message: string) => void
  collectAttachments?: (summarized: TurnMessage[], workspace: string) => Promise<string>
  /** T2.6 压缩后计划重注入：返回当前会话活动 plan（content + file），无 plan 返回 null/undefined */
  getActivePlan?: () => { content: string; file: string } | null
  /** T2.2 压缩后最近文件重注入：返回最近被引用的文件路径（workspace 内相对路径） */
  getRecentFiles?: () => string[]
  /** T2.2 压缩后激活技能摘要重注入：返回激活技能（name + description） */
  getActiveSkills?: () => Array<{ name: string; description: string }>
  /** P1-6 KV cache 复用：压缩请求的前缀消息（system + 保留 tail）。
   *  与主请求前缀一致时，OpenAI 兼容提供商按前缀自动命中 prompt cache；
   *  缺省返回空 → 行为与旧版一致（仅 user 消息） */
  getPrefix?: (messages: TurnMessage[], cutPoint: number) => TurnMessage[]
}

export interface Compactor {
  isDisabled(): boolean
  shouldCompact(tokens: number): boolean
  /** T2.2 是否应触发 microCompact（50% 余量阈值，无 LLM） */
  shouldMicroCompact(tokens: number): boolean
  /** T2.2 是否应触发 autoCompact（80% 余量阈值，LLM 摘要） */
  shouldAutoCompact(tokens: number): boolean
  maybeCompact(
    ctx: { messages: TurnMessage[]; tokens: number },
    signal?: AbortSignal
  ): Promise<CompactionResult | undefined>
  reset(): void
}

/**
 * T2.2 拼装压缩后重注入段（plan + 最近文件 + 激活技能）。
 * 各段独立 token 预算（plan 4K / files 8K / skills 2K），总计 ≤14K。
 * 返回最终 user 消息内容字符串；无任何重注入内容时返回空串。
 */
export function buildInjection(opts: {
  attachments?: string
  getActivePlan?: () => { content: string; file: string } | null
  getRecentFiles?: () => string[]
  getActiveSkills?: () => Array<{ name: string; description: string }>
  /** T2.2c 文件解析基准目录，缺省 process.cwd() */
  workspace?: string
}): string {
  const parts: string[] = []
  if (opts.attachments) parts.push(opts.attachments)
  // plan 段（T2.6 已有，T2.2 加 4K 预算）
  if (opts.getActivePlan) {
    const plan = opts.getActivePlan()
    if (plan && plan.content) {
      const capped = plan.content.slice(0, INJECTION_PLAN_BUDGET * 4) // 4 chars/token 估算
      parts.push(`## Active plan (re-injected after compaction)\nSource: ${plan.file}\n\n${capped}`)
    }
  }
  // 最近文件段（T2.2 新增）：从 workspace 读最近文件前 N 行
  if (opts.getRecentFiles) {
    const files = opts.getRecentFiles()
    if (files.length > 0) {
      const fileParts: string[] = []
      let total = 0
      for (const relPath of files) {
        if (total >= INJECTION_FILES_BUDGET) break
        try {
          const full = path.resolve(opts.workspace || process.cwd(), relPath)
          if (fs.existsSync(full) && fs.statSync(full).isFile()) {
            const content = fs.readFileSync(full, 'utf-8')
            const lines = content.split('\n').slice(0, 200)
            const body = lines.join('\n').slice(0, INJECTION_FILES_BUDGET - total)
            fileParts.push(`[${relPath}]\n${body}`)
            total += body.length
          }
        } catch (_e) {
          /* 跳过读不到的文件 */
        }
      }
      if (fileParts.length > 0) {
        parts.push(`## Recent files (re-injected after compaction)\n\n${fileParts.join('\n\n')}`)
      }
    }
  }
  // 激活技能段（T2.2 新增）：name + description，提醒模型当前激活的技能
  if (opts.getActiveSkills) {
    const skills = opts.getActiveSkills()
    if (skills.length > 0) {
      const lines: string[] = []
      let total = 0
      for (const s of skills) {
        const line = `- **${s.name}**: ${s.description || '(no description)'}`
        if (total + line.length > INJECTION_SKILLS_BUDGET) break
        lines.push(line)
        total += line.length
      }
      if (lines.length > 0) {
        parts.push(`## Active skills (re-injected after compaction)\n\n${lines.join('\n')}`)
      }
    }
  }
  return parts.length ? parts.join('\n\n') : ''
}

/**
 * 压缩器工厂：持有会话级状态（上次摘要 / 失败熔断计数）。
 * maybeCompact 由循环顶部调用（agent.ts §② / chat.ts 内层循环顶部），
 * 或在 413 反应式恢复时以超大 tokens 强压后重试一次（§12.3）。
 */
export function createCompactor(opts: CompactorOptions): Compactor {
  let failures = 0
  let disabled = false
  let lastSummary = ''
  const maxFailures = opts.maxFailures ?? MAX_COMPACTION_FAILURES
  const keepTokens = opts.keepTokens ?? KEEP_TAIL_TOKENS
  const llm = getLLM({
    provider: opts.provider,
    base_url: opts.base_url,
    api_key: opts.api_key,
    model: opts.model,
    temperature: opts.temperature ?? 0,
    max_tokens: SUMMARY_MAX_TOKENS,
  })
  const workspace = opts.workspace || process.cwd()

  const summarize = async (
    messages: TurnMessage[],
    prefix: TurnMessage[],
    signal?: AbortSignal
  ): Promise<string | null> => {
    const isFirst = lastSummary === ''
    const prompt = (isFirst ? SUMMARIZATION_PROMPT : UPDATE_SUMMARIZATION_PROMPT) + serializeForSummary(messages)
    // P1-6 KV cache 复用：请求 = [system, tail…, user(摘要指令)]，
    // 前缀与压缩后主请求一致 → provider 前缀缓存命中（缺省 prefix 为空，行为同旧版）
    // chat.ts 传入的前缀是 wire 格式（LLMMessage[]，tool_calls 为 OpenAI 线格式），
    // 类型上以 TurnMessage 承载，发送前按 LLMMessage 处理
    const req: LLMMessage[] = [
      ...(prefix as unknown as LLMMessage[]),
      { role: 'user', content: prompt },
    ]
    try {
      let out = ''
      for await (const event of llm.astream(req, undefined, signal)) {
        if (event.type === 'token') out += event.content
      }
      return out.trim()
    } catch (e) {
      if (signal?.aborted) return null
      opts.onError?.('compaction failed: ' + String((e as Error).message || e))
      return null
    }
  }

  return {
    isDisabled: () => disabled,
    shouldCompact: (tokens: number) => tokens > opts.contextWindow - CONTEXT_RESERVE_TOKENS,
    // T2.2 三层阈值：50% micro / 80% auto（与 maybeCompact 内部决策一致）
    shouldMicroCompact: (tokens: number) =>
      tokens > opts.contextWindow * MICRO_COMPACT_THRESHOLD_RATIO,
    shouldAutoCompact: (tokens: number) =>
      tokens > opts.contextWindow * AUTO_COMPACT_THRESHOLD_RATIO,

    async maybeCompact(ctx, signal): Promise<CompactionResult | undefined> {
      // T2.2b 熔断短路：已禁用直接返回（failures++ 时同步置 disabled，无需等下次入口）
      if (disabled) return undefined
      // T2.2 三层编排：先判断 auto（LLM 摘要），不达 auto 才尝试 micro（无 LLM）
      // 413 反应式路径以超大 tokens 调用，必走 auto 分支
      const tokens = ctx.tokens
      const needAuto = tokens > opts.contextWindow * AUTO_COMPACT_THRESHOLD_RATIO
      const needMicro =
        !needAuto && tokens > opts.contextWindow * MICRO_COMPACT_THRESHOLD_RATIO

      if (needAuto) {
        // === autoCompact：LLM 摘要（原 maybeCompact 主路径）===
        const cutPoint = findCutPoint(ctx.messages, keepTokens)
        if (cutPoint <= 0) return undefined
        // T2.2 microCompact 预处理：让被摘要的 tool_result 先减负，避免 LLM 读无效内容
        const preMicroed = microCompact(ctx.messages)
        const microMessages = preMicroed.messages
        const toSummarize = microMessages.slice(0, cutPoint)
        // P1-6 KV cache 复用：压缩请求前缀 = system + 保留 tail（与压缩后主请求一致）
        const prefix = opts.getPrefix ? opts.getPrefix(ctx.messages, cutPoint) : []
        const summary = await summarize(toSummarize, prefix, signal)
        if (summary === null) {
          failures++
          // T2.2b 失败次数达阈值时立即熔断，下次入口处短路返回（不再等一次调用才生效）
          if (failures >= maxFailures) {
            disabled = true
            opts.onError?.('auto-compaction disabled: 3 consecutive failures')
          }
          return undefined
        }
        failures = 0
        lastSummary = summary

        const attachments = opts.collectAttachments
          ? await opts.collectAttachments(toSummarize, workspace)
          : await collectFileAttachments(toSummarize, workspace)
        const stamp = new Date().toISOString()
        const boundary: TurnMessage = {
          role: 'user',
          content: `[Context compressed: ${cutPoint} messages summarized at ${stamp}]\n\n${summary}`,
        }
        const tail = ctx.messages.slice(cutPoint)
        // T2.2 重注入拼装（plan + 最近文件 + 激活技能）
        const injection = buildInjection({
          attachments,
          getActivePlan: opts.getActivePlan,
          getRecentFiles: opts.getRecentFiles,
          getActiveSkills: opts.getActiveSkills,
          workspace,
        })
        const resultMessages = injection
          ? [boundary, ...tail, { role: 'user', content: injection } as TurnMessage]
          : [boundary, ...tail]
        return { messages: resultMessages, summary, replaced: cutPoint, tier: 'auto' }
      }

      if (needMicro) {
        // === microCompact：无 LLM，仅丢旧 tool_result 占位 ===
        const { messages: microed, replaced } = microCompact(ctx.messages)
        if (replaced === 0) return undefined
        // microCompact 无摘要，summary 字段保留空串（consumers 不依赖）
        return {
          messages: microed,
          summary: '',
          replaced,
          tier: 'micro',
        }
      }

      return undefined
    },

    reset() {
      failures = 0
      disabled = false
      lastSummary = ''
    },
  }
}
