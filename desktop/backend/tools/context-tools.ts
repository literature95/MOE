// 模型自管上下文（实验）+ 用量计量表（参考 FreeHand）
// - context_view: 查看除 system / 当前轮 assistant 外的消息编号、大小与摘要
// - context_edit: 按编号 remove 或 replace 旧消息；先校验工具调用配对，失败不修改
// - formatContextMeter: 追加到每轮工具结果末尾的 [context-meter] 文本
import { estimateTokens } from '../models/tokens'
import type { LLMMessage } from '../models/llm'
import type { ToolDef } from '../types'

export interface ContextToolsOptions {
  getMessages: () => LLMMessage[]
  getContextWindow?: () => number | undefined
}

export interface ContextMeterInfo {
  round: number
  contextTokens: number
  contextWindow?: number
  sessionRequests?: number
  inputTokens?: number
  outputTokens?: number
  lastPromptTokens?: number
  costUsd?: number
  elapsedMs: number
  modelManaged?: boolean
}

export function formatContextMeter(info: ContextMeterInfo): string {
  const parts = [
    `round=${info.round}`,
    `context_tokens≈${info.contextTokens}`,
    info.contextWindow && info.contextWindow > 0
      ? `context_window=${info.contextWindow} (${((info.contextTokens / info.contextWindow) * 100).toFixed(1)}%)`
      : '',
    `session_requests=${info.sessionRequests ?? 0}`,
    `input_tokens=${info.inputTokens ?? 0}`,
    `output_tokens=${info.outputTokens ?? 0}`,
    info.lastPromptTokens !== undefined ? `last_prompt_tokens=${info.lastPromptTokens}` : '',
    `cost_usd=${(info.costUsd ?? 0).toFixed(4)}`,
    `elapsed_s=${(info.elapsedMs / 1000).toFixed(1)}`,
  ].filter(Boolean)
  const hint = info.modelManaged
    ? ' 上下文自管已开启：可先用 context_view 查看编号，再用 context_edit 删除或替换旧消息（system 不可编辑）。'
    : ''
  return `[context-meter] ${parts.join(' ')}${hint} [/context-meter]`
}

/** 校验对话消息（不含 system）的工具调用配对；返回 null 表示有效。 */
export function validateTranscript(messages: LLMMessage[]): string | null {
  let pending: Set<string> | null = null
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]
    if (!m || typeof m !== 'object') return `消息 ${i + 1} 无效`
    if (m.role === 'system') return `消息 ${i + 1} 不能是 system（系统提示不可编辑）`
    if (m.role === 'assistant') {
      if (pending && pending.size) return `消息 ${i + 1} 之前缺少工具结果：${[...pending].join(', ')}`
      const calls = Array.isArray(m.tool_calls) ? m.tool_calls : []
      const ids = calls
        .map((c) => (c && typeof c.id === 'string' ? c.id : ''))
        .filter((id): id is string => !!id)
      pending = ids.length ? new Set(ids) : null
    } else if (m.role === 'tool') {
      if (!pending || pending.size === 0) {
        return `消息 ${i + 1} 是孤立的工具结果（没有对应的 assistant tool_call）`
      }
      const id = typeof m.tool_call_id === 'string' ? m.tool_call_id : ''
      if (!pending.has(id)) return `消息 ${i + 1} 的 tool_call_id 不在待匹配集合中`
      pending.delete(id)
      if (pending.size === 0) pending = null
    } else if (pending && pending.size) {
      return `消息 ${i + 1} 之前缺少工具结果：${[...pending].join(', ')}`
    }
  }
  if (pending && pending.size) return `assistant 工具调用缺少结果：${[...pending].join(', ')}`
  return null
}

function previewMessage(m: LLMMessage): string {
  const content = typeof m.content === 'string' ? m.content : ''
  const calls = Array.isArray(m.tool_calls)
    ? m.tool_calls
        .map((c) => c?.function?.name || 'tool_call')
        .filter(Boolean)
    : []
  const suffix = calls.length ? `\n[tool_calls: ${calls.join(', ')}]` : ''
  const text = (content || '') + suffix
  return text.length > 240 ? text.slice(0, 240) + '…' : text
}

function asInt(v: unknown): number | null {
  const n = Number(v)
  return Number.isInteger(n) ? n : null
}

export function createContextTools(opts: ContextToolsOptions): ToolDef[] {
  const { getMessages, getContextWindow } = opts
  const viewTool: ToolDef = {
    name: 'context_view',
    description:
      '查看当前上下文消息编号、估算大小与内容摘要（编号从 1 开始，不含 system；当前轮 assistant 工具调用消息不在可编辑范围内）。需要压缩旧消息前先调用它。',
    parameters: {
      type: 'object',
      properties: {
        start: { type: 'integer', description: '可选：起始编号（从 1 开始）' },
        end: { type: 'integer', description: '可选：结束编号（包含）' },
      },
    },
    invoke: (args) => {
      const all = getMessages()
      const prefix = all.slice(1, all.length - 1)
      let start = 1
      let end = prefix.length
      if (args.start !== undefined) start = Math.max(1, asInt(args.start) ?? 1)
      if (args.end !== undefined) end = Math.min(prefix.length, asInt(args.end) ?? prefix.length)
      const entries: Array<Record<string, unknown>> = []
      if (start <= end) {
        for (let i = start; i <= end; i++) {
          const m = prefix[i - 1]
          const text = typeof m.content === 'string' ? m.content : ''
          const chars = text.length
          entries.push({
            index: i,
            role: m.role,
            chars,
            estimated_tokens: Math.ceil(chars / 4),
            preview: previewMessage(m),
          })
        }
      }
      return JSON.stringify(
        {
          context_estimated_tokens: estimateTokens(all as unknown as Array<{ content?: string }>),
          context_window: getContextWindow?.() ?? null,
          editable_count: prefix.length,
          editable_range: prefix.length ? `1..${prefix.length}` : 'none',
          note: '索引 1 起不含 system；当前轮的 assistant 工具调用消息与本轮待返回的工具结果暂不在可编辑列表内。',
          messages: entries,
        },
        null,
        2
      )
    },
    isReadOnly: () => true,
    concurrent: false,
  }

  const editTool: ToolDef = {
    name: 'context_edit',
    description:
      '编辑当前对话上下文（仅本轮之前的历史消息）：action=remove 删除区间内消息；action=replace 用一条摘要消息（默认 role=user）替换该区间。索引从 1 开始（不含 system）。若编辑会破坏 assistant tool_call 与 tool 结果的配对会被拒绝且不修改。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['remove', 'replace'] },
        start: { type: 'integer', description: '起始编号（从 1 开始）' },
        end: { type: 'integer', description: '结束编号（包含），默认等于 start' },
        content: { type: 'string', description: 'action=replace 时的摘要内容（非空）' },
        role: {
          type: 'string',
          enum: ['user', 'assistant'],
          description: 'action=replace 时的摘要角色，默认 user',
        },
      },
      required: ['action', 'start'],
    },
    invoke: (args) => {
      const action = String(args.action || '')
      if (action !== 'remove' && action !== 'replace') {
        return '上下文编辑被拒绝（未修改）：action 必须是 remove 或 replace'
      }
      const all = getMessages()
      const prefix = all.slice(1, all.length - 1)
      if (!prefix.length) return '上下文编辑被拒绝（未修改）：当前没有可编辑的消息'
      const start = asInt(args.start)
      const end = args.end === undefined ? start : asInt(args.end)
      if (
        start === null ||
        end === null ||
        start < 1 ||
        end < start ||
        end > prefix.length
      ) {
        return `上下文编辑被拒绝（未修改）：索引超出范围，可编辑编号为 1..${prefix.length}`
      }
      let replacement: LLMMessage | null = null
      if (action === 'replace') {
        const content = typeof args.content === 'string' ? args.content : ''
        if (!content.trim()) return '上下文编辑被拒绝（未修改）：replace 需要非空 content'
        const role = String(args.role || 'user') === 'assistant' ? 'assistant' : 'user'
        replacement = { role, content }
      }
      const next = prefix.slice()
      const count = end - start + 1
      if (action === 'remove') next.splice(start - 1, count)
      else next.splice(start - 1, count, replacement as LLMMessage)
      const invalid = validateTranscript(next)
      if (invalid) return `上下文编辑被拒绝（未修改）：${invalid}`
      all.splice(1, all.length - 2, ...next)
      const remaining = Math.max(0, all.length - 2)
      const tokens = estimateTokens(all as unknown as Array<{ content?: string }>)
      return `已应用上下文编辑（${action} 索引 ${start}${end !== start ? `-${end}` : ''}）。当前可编辑消息数 ${remaining}，估算上下文 ${tokens} tokens。`
    },
    isReadOnly: () => true,
    concurrent: false,
  }

  return [viewTool, editTool]
}
