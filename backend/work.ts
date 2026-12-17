// 工作模式 AI 运行通道：独立工具循环（不写会话历史），只开放工作区文件类工具，
// 写入前取旧内容、写成功后快照旧内容并推送 file_changed 事件。
import fs from 'fs'
import path from 'path'
import { runTurn } from './agent'
import type { TurnMessage, ToolDef, AgentEvent } from './types'
import { setWorkspace, getAllTools } from './tools/registry'
import { _resolve } from './tools/workspace'
import {
  resolveWorkspaceFile,
  normalizeWorkPath,
  recordWorkSnapshot,
} from './work-history'

export interface WorkChangedFile {
  path: string
  created: boolean
}

export type WorkStreamEvent =
  | { type: 'status'; message: string }
  | { type: 'tool_start'; name: string; args: Record<string, unknown> }
  | { type: 'tool_end'; name: string; ok: boolean }
  | { type: 'file_changed'; path: string; created: boolean }
  | { type: 'done'; changed: WorkChangedFile[]; summary: string }
  | { type: 'error'; message: string }

export interface WorkRunBody {
  work?: boolean
  ws_path?: string
  input_path?: string
  config?: {
    provider?: string
    base_url?: string
    api_key?: string
    model?: string
    temperature?: number
  }
}

const MAX_READ_BYTES = 1024 * 1024
const MAX_TURNS = 30
// 只开放工作区文件类工具，避免工作模式接触 shell / 网络 / 子代理等工具
const WORK_TOOL_NAMES = new Set(['read_file', 'grep', 'glob', 'list_files', 'write_file', 'edit_file'])

const SYSTEM_PROMPT = `你是工作模式的文档编辑助手。用户会提供一份输入文档，输入文档中包含对项目文档的编辑要求。
请按以下规则工作：
1. 仔细阅读输入文档中的编辑要求，自行判断需要新建或修改工作区中的哪些文档（可能是一个，也可能是多个）。
2. 先用 read_file 读取相关现有文档，再用 write_file 或 edit_file 写入或修改目标文档；新建文档用 write_file。
3. 输入文档本身是只读的，禁止修改输入文档。
4. 保留未被要求改动的内容；文档语言与输入文档保持一致；保持原有格式与结构。
5. 不要向用户提问，直接完成编辑。完成后用简短中文总结新建/修改了哪些文件。`

function toPosixRel(ws: string, abs: string): string {
  return path.relative(ws, abs).replace(/\\/g, '/')
}

function readWorkspaceText(absPath: string): string {
  const stat = fs.statSync(absPath)
  if (stat.size > MAX_READ_BYTES) {
    throw new Error(`输入文档过大 (${Math.floor(stat.size / 1024)}KB)，超过 1MB 限制`)
  }
  const raw = fs.readFileSync(absPath)
  if (raw.subarray(0, 8192).includes(0)) {
    throw new Error('输入文档是二进制文件，无法按文本处理')
  }
  return raw.toString('utf-8')
}

/** 包装写类工具：禁止改输入文档；写成功后旧内容入历史并推送 file_changed */
function wrapWriteTool(
  orig: ToolDef,
  ws: string,
  inputAbs: string,
  emit: (evt: WorkStreamEvent) => void,
  changed: Map<string, WorkChangedFile>
): ToolDef {
  return {
    ...orig,
    invoke: async (args, signal, onPartial) => {
      const relArg = String(args.path || '')
      const abs = _resolve(relArg)
      if (normalizeWorkPath(abs) === normalizeWorkPath(inputAbs)) {
        throw new Error('输入文档是只读的，禁止修改输入文档')
      }
      let existedBefore = false
      let oldText: string | null = null
      try {
        if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
          existedBefore = true
          const raw = fs.readFileSync(abs)
          if (!raw.subarray(0, 8192).includes(0)) oldText = raw.toString('utf-8')
        }
      } catch (_e) {
        /* 读取失败按不存在旧内容处理 */
      }
      const result = await orig.invoke(args, signal, onPartial)
      let newText: string | null = null
      try {
        if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
          newText = fs.readFileSync(abs, 'utf-8')
        }
      } catch (_e) {
        newText = null
      }
      const changedContent = oldText === null || newText === null ? true : oldText !== newText
      if (!changedContent) return result
      if (oldText !== null) recordWorkSnapshot(abs, oldText, 'ai')
      const rel = toPosixRel(ws, abs)
      changed.set(rel, { path: rel, created: !existedBefore })
      emit({ type: 'file_changed', path: rel, created: !existedBefore })
      return result
    },
  }
}

export function buildWorkTools(
  ws: string,
  inputAbs: string,
  emit: (evt: WorkStreamEvent) => void,
  changed: Map<string, WorkChangedFile>
): ToolDef[] {
  return getAllTools(ws)
    .filter((t) => WORK_TOOL_NAMES.has(t.name))
    .map((t) =>
      t.name === 'write_file' || t.name === 'edit_file'
        ? wrapWriteTool(t, ws, inputAbs, emit, changed)
        : t
    )
}

async function executeWork(
  body: WorkRunBody,
  emit: (evt: WorkStreamEvent) => void,
  signal?: AbortSignal
): Promise<void> {
  const wsRaw = String(body.ws_path || '')
  const inputRelRaw = String(body.input_path || '')
  if (!wsRaw) throw new Error('未设置工作区')
  const ws = path.resolve(wsRaw)
  if (!fs.existsSync(ws) || !fs.statSync(ws).isDirectory()) throw new Error('工作区目录不存在')
  if (!inputRelRaw) throw new Error('未选择输入文档')
  const inputAbs = resolveWorkspaceFile(ws, inputRelRaw)
  if (!inputAbs) throw new Error('输入文档不在工作区范围内')
  if (!fs.existsSync(inputAbs) || !fs.statSync(inputAbs).isFile()) {
    throw new Error('输入文档不存在')
  }
  const inputContent = readWorkspaceText(inputAbs)
  const inputRel = toPosixRel(ws, inputAbs)

  const cfg = body.config || {}
  if (!cfg.model) throw new Error('未配置活跃模型，请先在设置中选择模型')

  setWorkspace(ws)
  const changed = new Map<string, WorkChangedFile>()
  const tools = buildWorkTools(ws, inputAbs, emit, changed)

  const userContent =
    `请阅读下面的输入文档，并按其内容/要求完成对工作区文档的编辑。\n` +
    `输入文档路径（只读）：${inputRel}\n\n` +
    `【输入文档内容开始】\n${inputContent}\n【输入文档内容结束】`

  emit({ type: 'status', message: 'AI 正在分析输入文档…' })

  let lastStopReason = ''
  const emitAgent = (evt: AgentEvent): void => {
    if (evt.type === 'message_end') {
      const m = evt.message as unknown as { role?: string; stopReason?: string }
      if (m.role === 'assistant' && m.stopReason) lastStopReason = m.stopReason
    } else if (evt.type === 'tool_execution_start') {
      if (WORK_TOOL_NAMES.has(evt.toolName)) {
        emit({
          type: 'tool_start',
          name: evt.toolName,
          args: (evt.args || {}) as Record<string, unknown>,
        })
      }
    } else if (evt.type === 'tool_execution_end') {
      if (WORK_TOOL_NAMES.has(evt.toolName)) {
        emit({ type: 'tool_end', name: evt.toolName, ok: !evt.isError })
      }
    }
  }

  const messages = (await runTurn(
    {
      systemPrompt: SYSTEM_PROMPT,
      messages: [{ role: 'user', content: userContent }] as unknown as TurnMessage[],
      tools,
      provider: cfg.provider || 'openai',
      base_url: cfg.base_url || '',
      api_key: cfg.api_key || '',
      model: cfg.model,
      temperature: cfg.temperature ?? 0.7,
      maxTurns: MAX_TURNS,
    },
    signal || new AbortController().signal,
    emitAgent
  )) as unknown as Array<{ role?: string; content?: unknown }>

  if (lastStopReason === 'error') {
    throw new Error('模型调用失败，请检查模型配置或网络后重试')
  }

  let summary = ''
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m.role === 'assistant' && typeof m.content === 'string' && m.content.trim()) {
      summary = m.content.trim()
      break
    }
  }

  emit({ type: 'done', changed: Array.from(changed.values()), summary })
}

/**
 * 工作模式流式执行：事件推入队列，外部按 AsyncGenerator 消费。
 * 事件顺序：status/tool_start/tool_end/file_changed... → done 或 error。
 */
export async function* streamWork(
  body: WorkRunBody,
  signal?: AbortSignal
): AsyncGenerator<WorkStreamEvent> {
  const queue: WorkStreamEvent[] = []
  let finished = false
  let wake: (() => void) | null = null
  const wakeConsumer = (): void => {
    if (wake) {
      const w = wake
      wake = null
      w()
    }
  }
  const emit = (evt: WorkStreamEvent): void => {
    queue.push(evt)
    wakeConsumer()
  }
  const run = (async () => {
    try {
      await executeWork(body, emit, signal)
    } catch (e) {
      emit({ type: 'error', message: String((e as Error).message || e) })
    } finally {
      finished = true
      wakeConsumer()
    }
  })()

  while (true) {
    if (queue.length) {
      yield queue.shift() as WorkStreamEvent
      continue
    }
    if (finished) break
    await new Promise<void>((r) => {
      wake = r
    })
  }
  await run
}
