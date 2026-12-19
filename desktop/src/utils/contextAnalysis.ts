// T1.4 上下文构成分析（对齐 CC contextAnalysis）：按 block 类型统计 token
// token 估算镜像后端 estimateTokens（字符数 / 4），仅用于构成展示，非精确值
import type { Message } from '../store'

const CHARS_PER_TOKEN = 4

function est(s: string | undefined | null): number {
  return Math.ceil((s || '').length / CHARS_PER_TOKEN)
}

export interface BlockStat {
  user: number
  assistant: number
  toolCalls: number
  toolResults: number
}

export interface ToolAgg {
  name: string
  count: number
  argTokens: number
  resultTokens: number
  errors: number
}

export interface RepeatRead {
  path: string
  count: number
  tokens: number
}

export interface ContextAnalysis {
  block: BlockStat
  totalTokens: number
  tools: ToolAgg[]
  repeatReads: RepeatRead[]
}

function callName(c: NonNullable<Message['tool_calls']>[number]): string {
  return c.function?.name || c.name || ''
}

function callArgsText(c: NonNullable<Message['tool_calls']>[number]): string {
  return c.function?.arguments || ''
}

function parseArgs(c: NonNullable<Message['tool_calls']>[number]): Record<string, unknown> {
  const text = callArgsText(c)
  if (!text) return {}
  try {
    return JSON.parse(text) as Record<string, unknown>
  } catch {
    return {}
  }
}

function readPath(name: string, args?: Record<string, unknown>): string | null {
  if (name !== 'read_file' && name !== 'read') return null
  const p = (args?.path ?? args?.file_path) as string | undefined
  return p || null
}

// 当前会话上下文构成分析（纯函数）
export function analyzeContext(messages: Message[]): ContextAnalysis {
  const block: BlockStat = { user: 0, assistant: 0, toolCalls: 0, toolResults: 0 }
  const toolMap = new Map<string, ToolAgg>()
  const readMap = new Map<string, RepeatRead>()

  const addTool = (name: string, argTokens: number, resultTokens: number, ok: boolean): void => {
    const t = toolMap.get(name) || { name, count: 0, argTokens: 0, resultTokens: 0, errors: 0 }
    t.count++
    t.argTokens += argTokens
    t.resultTokens += resultTokens
    if (!ok) t.errors++
    toolMap.set(name, t)
  }

  for (const msg of messages) {
    if (msg.role === 'tool') {
      const n = est(msg.content)
      block.toolResults += n
      addTool('(tool)', 0, n, true)
      continue
    }
    const calls = msg.tool_calls || []
    let callTokens = 0
    for (const c of calls) {
      const text = callArgsText(c)
      callTokens += est(text)
      const name = callName(c)
      addTool(name, est(text), 0, true)
      const p = readPath(name, parseArgs(c))
      if (p) {
        const r = readMap.get(p) || { path: p, count: 0, tokens: 0 }
        r.count++
        r.tokens += est(text)
        readMap.set(p, r)
      }
    }
    const steps = msg.tools || []
    for (const s of steps) {
      const argTokens = est(JSON.stringify(s.args || {}))
      callTokens += argTokens
      const resTokens = est(s.result)
      block.toolResults += resTokens
      addTool(s.name, argTokens, resTokens, s.ok !== false)
      const p = readPath(s.name, s.args)
      if (p) {
        const r = readMap.get(p) || { path: p, count: 0, tokens: 0 }
        r.count++
        r.tokens += argTokens
        readMap.set(p, r)
      }
    }
    block.toolCalls += callTokens
    if (msg.role === 'user') block.user += est(msg.content)
    else block.assistant += est(msg.content)
  }

  const repeatReads = [...readMap.values()].filter((r) => r.count >= 2).sort((a, b) => b.tokens - a.tokens)
  const totalTokens = block.user + block.assistant + block.toolCalls + block.toolResults
  return {
    block,
    totalTokens,
    tools: [...toolMap.values()].sort((a, b) => b.argTokens + b.resultTokens - (a.argTokens + a.resultTokens)),
    repeatReads,
  }
}
