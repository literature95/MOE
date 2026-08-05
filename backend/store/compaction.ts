// Layer 7 — 上下文压缩（见 TURN-BASED-LOOP.md §12）
// 循环顶部触发：token 估算超过 contextWindow − 16K reserve 时，
// 把历史消息摘要成固定结构注入 boundary 消息，并恢复附件（@file 重新读取）。
// 失败熔断：连续 3 次压缩失败 → 停止自动压缩（§12.3）
import fs from 'fs'
import path from 'path'
import { getLLM } from '../models/llm'
import { getProviderInfo } from '../models/providers'
import type { CompactionResult, TurnMessage } from '../types'

export const CONTEXT_RESERVE_TOKENS = 16_384
export const KEEP_TAIL_TOKENS = 20_480
export const SUMMARY_MAX_TOKENS = 4_096
export const MAX_COMPACTION_FAILURES = 3
const PER_MESSAGE_CAP = 4_000
const ATTACHMENT_LINE_CAP = 200
const ATTACHMENT_TOTAL_CAP = 32_768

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
}

export interface Compactor {
  isDisabled(): boolean
  shouldCompact(tokens: number): boolean
  maybeCompact(
    ctx: { messages: TurnMessage[]; tokens: number },
    signal?: AbortSignal
  ): Promise<CompactionResult | undefined>
  reset(): void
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

  const summarize = async (messages: TurnMessage[], signal?: AbortSignal): Promise<string | null> => {
    const isFirst = lastSummary === ''
    const prompt = (isFirst ? SUMMARIZATION_PROMPT : UPDATE_SUMMARIZATION_PROMPT) + serializeForSummary(messages)
    try {
      let out = ''
      for await (const event of llm.astream([{ role: 'user', content: prompt }], undefined, signal)) {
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

    async maybeCompact(ctx, signal): Promise<CompactionResult | undefined> {
      if (disabled) return undefined
      if (failures >= maxFailures) {
        disabled = true
        opts.onError?.('auto-compaction disabled: 3 consecutive failures')
        return undefined
      }
      const cutPoint = findCutPoint(ctx.messages, keepTokens)
      if (cutPoint <= 0) return undefined
      const toSummarize = ctx.messages.slice(0, cutPoint)
      const summary = await summarize(toSummarize, signal)
      if (summary === null) {
        failures++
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
      const resultMessages = attachments
        ? [boundary, ...tail, { role: 'user', content: attachments } as TurnMessage]
        : [boundary, ...tail]
      return { messages: resultMessages, summary, replaced: cutPoint }
    },

    reset() {
      failures = 0
      disabled = false
      lastSummary = ''
    },
  }
}
