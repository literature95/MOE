// Layer 2 工具管道：prepare → execute → finalize 三阶段（见 TURN-BASED-LOOP.md §7）
// 失败当数据：任何异常都转成 isError 结果文本，不让异常打断循环
import fs from 'fs'
import os from 'os'
import path from 'path'
import type {
  ToolDef,
  TurnMessage,
  ToolCallArg,
  ToolResultEntry,
  BeforeToolCallContext,
  AfterToolCallContext,
  BeforeToolCallResult,
  AfterToolCallResult,
} from '../types'
import { truncateHead, truncateTail } from '../truncate'
import { getWorkspace } from './workspace'

// T1.1 大输出落盘（对齐 CC toolResultStorage）：
// - 阈值：未声明 maxResultSizeChars 的工具默认 50_000 字符
// - 位置：工作区内 .moe-agent/tool-results/（read_file 可直接读回）；无工作区时回退系统临时目录
// - 文件名：按 toolCallId 命名，同一工具调用的重放（压缩/恢复）不重复写盘，prompt cache 前缀稳定
// - 指针格式：<persisted-output> 标记 + 全量路径 + 预览（2000 字符）+ hasMore 后缀
export const DEFAULT_MAX_RESULT_SIZE_CHARS = 50_000
const PREVIEW_SIZE_CHARS = 2000

export function persistToolResult(toolCallId: string, toolName: string, result: string): string {
  const workspace = getWorkspace()
  const dir = workspace
    ? path.join(workspace, '.moe-agent', 'tool-results')
    : path.join(os.tmpdir(), 'moe-persisted')
  try {
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, `${toolCallId}.txt`)
    if (!fs.existsSync(file)) fs.writeFileSync(file, result, 'utf-8')
    // 工作区内落盘给相对路径（read_file 按相对工作区解析），否则给绝对路径
    const ref = workspace ? path.relative(workspace, file).replace(/\\/g, '/') : file
    const preview = result.slice(0, PREVIEW_SIZE_CHARS)
    const hasMore = result.length > PREVIEW_SIZE_CHARS
    return (
      `<persisted-output>\n` +
      `Output too large (${result.length} chars). Full output saved to: ${ref}\n\n` +
      `Preview (first ${PREVIEW_SIZE_CHARS} chars):\n${preview}${hasMore ? '\n...[preview truncated]' : ''}\n` +
      `</persisted-output>`
    )
  } catch (_e) {
    return result // 落盘失败回退原结果（由 truncate 接管）
  }
}

export type PreparedToolCall =
  | { kind: 'prepared'; tool: ToolDef; args: Record<string, unknown> }
  | { kind: 'immediate'; result: string; isError: boolean }

export interface ExecutedToolCall {
  kind: 'executed'
  result: string
  isError: boolean
  terminate: boolean
}

export interface ToolBatchResult {
  results: ToolResultEntry[]
  terminate: boolean
}

export interface PipelineConfig {
  tools: ToolDef[]
  beforeToolCall?: (ctx: BeforeToolCallContext, signal?: AbortSignal) => Promise<BeforeToolCallResult | undefined>
  afterToolCall?: (ctx: AfterToolCallContext, signal?: AbortSignal) => Promise<AfterToolCallResult | undefined>
}

// 轻量参数校验 + 容错强转（参照 pi validation.ts）
export function validateToolArguments(
  parameters: Record<string, unknown>,
  args: Record<string, unknown>
): { ok: boolean; errors: string[]; args: Record<string, unknown> } {
  const schema = parameters as { type?: string; properties?: Record<string, unknown>; required?: string[] }
  const properties = (schema.properties || {}) as Record<string, { type?: string }>
  const required: string[] = Array.isArray(schema.required) ? schema.required : []
  const out = { ...args }
  const errors: string[] = []

  for (const key of required) {
    const v = out[key]
    if (v === undefined || v === null || v === '') errors.push(`missing required argument: ${key}`)
  }
  for (const [key, prop] of Object.entries(properties)) {
    const v = out[key]
    if (v === undefined || v === null) continue
    if (prop.type === 'number' && typeof v !== 'number') {
      const n = Number(v)
      if (Number.isNaN(n)) errors.push(`argument ${key} expects number, got ${JSON.stringify(v)}`)
      else out[key] = n
    } else if (prop.type === 'boolean' && typeof v !== 'boolean') {
      if (v === 'true') out[key] = true
      else if (v === 'false') out[key] = false
      else errors.push(`argument ${key} expects boolean, got ${JSON.stringify(v)}`)
    }
  }
  return { ok: errors.length === 0, errors, args: out }
}

export async function prepareToolCall(
  toolCall: ToolCallArg,
  ctx: { messages: TurnMessage[] },
  config: PipelineConfig,
  signal: AbortSignal
): Promise<PreparedToolCall> {
  const tool = config.tools.find((t) => t.name === toolCall.name)
  if (!tool) return { kind: 'immediate', result: `Unknown tool: ${toolCall.name}`, isError: true }

  let args: Record<string, unknown> = { ...(toolCall.args || {}) }
  if (tool.prepareArguments) args = tool.prepareArguments(args)

  const v = validateToolArguments(tool.parameters, args)
  if (!v.ok) {
    return { kind: 'immediate', result: `Invalid arguments for ${tool.name}: ${v.errors.join('; ')}`, isError: true }
  }
  args = v.args

  if (config.beforeToolCall) {
    const decision = await config.beforeToolCall({ toolCall, messages: ctx.messages }, signal)
    if (decision) {
      if (decision.permission === 'deny') {
        return { kind: 'immediate', result: `Permission denied for ${tool.name}: ${decision.reason || 'denied by policy'}`, isError: true }
      }
      if (decision.permission === 'ask') {
        return {
          kind: 'immediate',
          result: `Permission required for ${tool.name}: ${decision.reason || 'ask user'}`,
          isError: false,
        }
      }
      if (decision.block) {
        return { kind: 'immediate', result: `[blocked] ${decision.reason || 'blocked by policy'}`, isError: false }
      }
    }
  }
  return { kind: 'prepared', tool, args }
}

export async function executePreparedToolCall(
  prepared: PreparedToolCall,
  signal: AbortSignal,
  onPartial?: (chunk: string) => void
): Promise<ExecutedToolCall> {
  if (prepared.kind === 'immediate') {
    return { kind: 'executed', result: prepared.result, isError: prepared.isError, terminate: false }
  }
  const { tool, args } = prepared
  try {
    const result = await tool.invoke(args, signal, onPartial)
    return { kind: 'executed', result: String(result), isError: false, terminate: false }
  } catch (e) {
    if (signal.aborted) return { kind: 'executed', result: 'Operation aborted', isError: true, terminate: false }
    return { kind: 'executed', result: `Error: ${(e as Error).message}`, isError: true, terminate: false }
  }
}

export async function finalizeExecutedToolCall(
  executed: ExecutedToolCall,
  toolCall: ToolCallArg,
  ctx: { messages: TurnMessage[] },
  config: PipelineConfig,
  toolDef: ToolDef | undefined,
  signal: AbortSignal
): Promise<ExecutedToolCall> {
  let out = { ...executed }
  if (config.afterToolCall) {
    const r = await config.afterToolCall(
      { toolCall, messages: ctx.messages, result: executed.result, isError: executed.isError },
      signal
    )
    if (r) {
      if (r.content !== undefined) out.result = r.content
      if (r.terminate !== undefined) out.terminate = r.terminate
    }
  }
  // 大输出落盘优先于截断（落盘成功后返回预览短文本，截断逻辑对其无影响）
  // T1.1：未声明 maxResultSizeChars 的工具用全局默认 50k
  const maxChars = toolDef?.maxResultSizeChars ?? DEFAULT_MAX_RESULT_SIZE_CHARS
  if (!out.isError && out.result.length > maxChars) {
    out.result = persistToolResult(toolCall.id, toolDef?.name || '', out.result)
  }
  if (toolDef && toolDef.truncate && toolDef.truncate !== 'none' && !out.isError && out.result.length > 0) {
    out.result = toolDef.truncate === 'head' ? truncateHead(out.result) : truncateTail(out.result)
  }
  return out
}

// 分批执行（两段式）：
// prepareToolBatch：校验 + 权限决策（含弹窗 await），权限事件在调用方控制下于执行前冲刷
// executePreparedToolBatch：concurrent 并行（Promise.allSettled）/其余串行，结果严格按原顺序回填
export async function prepareToolBatch(
  toolCalls: ToolCallArg[],
  ctx: { messages: TurnMessage[] },
  config: PipelineConfig,
  signal: AbortSignal
): Promise<Array<{ call: ToolCallArg; prepared: PreparedToolCall }>> {
  return Promise.all(
    toolCalls.map((call) => prepareToolCall(call, ctx, config, signal).then((p) => ({ call, prepared: p })))
  )
}

export async function executePreparedToolBatch(
  preparedList: Array<{ call: ToolCallArg; prepared: PreparedToolCall }>,
  ctx: { messages: TurnMessage[] },
  config: PipelineConfig,
  signal: AbortSignal,
  onPartial?: (toolCallId: string, chunk: string) => void
): Promise<ToolBatchResult> {
  if (preparedList.length === 0) return { results: [], terminate: false }

  const entries: Array<{ call: ToolCallArg; exec: ExecutedToolCall }> = new Array(preparedList.length)
  const concurrentIdx: number[] = []
  const serialIdx: number[] = []
  preparedList.forEach(({ call, prepared: p }, i) => {
    if (p.kind === 'immediate') {
      entries[i] = { call, exec: { kind: 'executed', result: p.result, isError: p.isError, terminate: false } }
    } else if (p.tool.concurrent) {
      concurrentIdx.push(i)
    } else {
      serialIdx.push(i)
    }
  })

  const run = async (i: number) => {
    const { call, prepared: p } = preparedList[i]
    const exec = await executePreparedToolCall(
      p,
      signal,
      p.kind === 'prepared' ? (chunk) => onPartial?.(call.id, chunk) : undefined
    )
    entries[i] = { call, exec: await finalizeExecutedToolCall(exec, call, ctx, config, p.kind === 'prepared' ? p.tool : undefined, signal) }
  }

  await Promise.allSettled(concurrentIdx.map(run))

  for (const i of serialIdx) {
    if (signal.aborted) {
      const call = preparedList[i].call
      entries[i] = { call, exec: { kind: 'executed', result: 'Operation aborted', isError: true, terminate: false } }
      continue
    }
    await run(i)
  }

  const results: ToolResultEntry[] = entries.map((e) => ({
    toolCallId: e.call.id,
    result: e.exec.result,
    isError: e.exec.isError,
  }))
  // 批内全部 terminate 才 terminate（LLM 连续收到多个终止信号才可信）
  const terminate = entries.length > 0 && entries.every((e) => e.exec.terminate)
  return { results, terminate }
}

export async function executeToolBatch(
  toolCalls: ToolCallArg[],
  ctx: { messages: TurnMessage[] },
  config: PipelineConfig,
  signal: AbortSignal,
  onPartial?: (toolCallId: string, chunk: string) => void
): Promise<ToolBatchResult> {
  const preparedList = await prepareToolBatch(toolCalls, ctx, config, signal)
  return executePreparedToolBatch(preparedList, ctx, config, signal, onPartial)
}
