// 工作模式 AI 运行通道：独立工具循环（不写会话历史），只开放工作区文件类工具，
// 写入前取旧内容、写成功后快照旧内容并推送 file_changed 事件。
import fs from 'fs'
import path from 'path'
import { runTurn } from './agent'
import type { TurnMessage, ToolDef, AgentEvent } from './types'
import { setWorkspace, getAllTools } from './tools/registry'
import { _resolve } from './tools/workspace'
import { getProviderInfo } from './models/providers'
import {
  resolveWorkspaceFile,
  normalizeWorkPath,
  recordWorkSnapshot,
} from './work-history'
import {
  decideAnalysisMode,
  formatLineDiff,
  loadWorkState,
  saveWorkState,
  type WorkAnalysisMode,
} from './work-state'

export interface WorkChangedFile {
  path: string
  created: boolean
}

export type WorkStreamEvent =
  | { type: 'status'; message: string }
  | { type: 'analysis_mode'; mode: WorkAnalysisMode; reason: string }
  | { type: 'warning'; message: string }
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
    /** 当前模型是否支持视觉输入（缺省时按提供商目录 capabilities 推导） */
    vision?: boolean
  }
}

const MAX_READ_BYTES = 1024 * 1024
const MAX_TURNS = 30
const MAX_INPUT_IMAGES = 6
const MAX_IMAGE_BYTES = 5 * 1024 * 1024
export const WORK_INPUT_DIR = 'input'
export const WORK_OUTPUT_DIR = 'output'
export const WORK_INPUT_ASSETS_DIR = 'input/input-assets'
export const WORK_INPUT_FILE = 'input/input.md'
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'])
const IGNORE_WORKSPACE_ENTRIES = new Set([
  'node_modules',
  '.git',
  '__pycache__',
  '.venv',
  'venv',
  'env',
  'dist',
  'build',
  '.next',
  '.nuxt',
  'target',
  '.cache',
  '.idea',
  '.moe',
  '.moe-agent',
])
// 只开放工作区文件类工具，避免工作模式接触 shell / 网络 / 子代理等工具
const WORK_TOOL_NAMES = new Set(['read_file', 'grep', 'glob', 'list_files', 'write_file', 'edit_file'])

function buildSystemPrompt(mode: WorkAnalysisMode): string {
  return `你是工作模式的文档编辑助手。用户会要求你按一份输入文档对输出文档进行创建或修改。
工作区结构：input/ 目录存放输入文档（只读）与输入资料/截图（只读）；output/ 目录是输出文件夹，你新建或修改的所有文档都必须写入 output/ 目录内（write_file / edit_file 仅允许操作 output/ 下的文件，写入其他位置会被拒绝）；读取资料时可用 read_file / grep 读取工作区内的输入资料与其他已有文件。
请按以下规则工作：
1. 全量模式下用户消息会给出【输入文档内容】；增量模式下给出【本次输入改动】、【上次运行摘要】与输入文档只读路径（必要时可用 read_file 查看全文）。请按其中的要求完成编辑。
2. 用户消息末尾会给出【工作区文件清单】：动手前先查看清单。若工作区存在与任务相关的原始资料（HTML 快照、文本、Markdown、图片等），必须先使用 read_file / grep 读取并以其为事实依据，不得凭常识编造规则或数据；已有原始资料时不要用"待核实/示意"代替实际内容，并在文档中注明依据来源文件。输入文档中形如 @file:路径 的内容是对工作区已有文件的明确引用，必须用 read_file 读取后再处理；@file: 引用的图片文件与旧版 Markdown 图片引用会作为截图随消息附带，需结合图片内容分析；若 @file: 指向文件夹，消息末尾会附带该文件夹内的文件清单，请用 read_file / grep 读取其中需要的文件。
3. 同一主题优先用 edit_file 更新 output/ 中已有相关文档，不要反复新建近义名称的重复文档（例如 xxx-分析.md / xxx-分析与选题方案.md / xxx-选题推荐.md）；只有确实需要新主题或输入明确要求新建时才用 write_file 在 output/ 内新建（例如 output/报告.md）。
4. 如果输入要求删除、改名或替换某个结论/名称，必须找到并修改 output/ 中所有相关现有文档，而不是只写一份新文档。
5. 先用 read_file 读取相关现有文档，再用 write_file 或 edit_file 写入或修改 output/ 内的目标文档；多份文档之间的结论、名称与数字必须保持一致。
6. 输入文档与 input/ 目录内的输入资料是只读的，禁止修改。
7. 保留未被要求改动的内容；文档语言与输入文档保持一致；保持原有格式与结构。
8. 不要向用户提问，直接完成编辑。完成后用简短中文总结在 output/ 中新建/修改了哪些文件。${
    mode === 'incremental'
      ? `\n9. 【本次为增量分析】输入文档只改动了部分内容：只处理用户消息"本次输入改动"中列出的增删内容，未涉及的要求与文档保持不变；禁止重写未受影响的文档或段落，优先用 edit_file 做最小修改。`
      : `\n9. 【本次为全量分析】请综合输入文档全文与工作区现有资料，更新或创建 output/ 中的相关文档并确保结论一致。`
  }`
}

function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)}MB`
  if (bytes >= 1024) return `${Math.round(bytes / 1024)}KB`
  return `${bytes}B`
}

/** 生成工作区文件清单（递归展示 input/ 与 output/ 等目录，供模型知道有哪些原始资料与已有文档） */
export function buildWorkspaceListing(ws: string, inputRel: string): string {
  const MAX_LINES = 80
  const lines: string[] = []
  const walk = (dir: string, relPrefix: string, depth: number): void => {
    if (lines.length >= MAX_LINES) return
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch (_e) {
      return
    }
    entries = entries
      .filter((e) => !IGNORE_WORKSPACE_ENTRIES.has(e.name) && !e.name.startsWith('.'))
      .sort((a, b) => {
        const ad = a.isDirectory() ? 0 : 1
        const bd = b.isDirectory() ? 0 : 1
        if (ad !== bd) return ad - bd
        return a.name.toLowerCase().localeCompare(b.name.toLowerCase())
      })
    for (const e of entries) {
      if (lines.length >= MAX_LINES) break
      const rel = relPrefix ? `${relPrefix}/${e.name}` : e.name
      if (e.isDirectory()) {
        lines.push(`- ${rel}/（目录）`)
        if (depth < 2) walk(path.join(dir, e.name), rel, depth + 1)
      } else if (e.isFile()) {
        let size = 0
        try {
          size = fs.statSync(path.join(dir, e.name)).size
        } catch (_e) {
          /* ignore */
        }
        let tag = ''
        if (rel === inputRel) tag = '，输入文档（只读）'
        else if (rel.startsWith(`${WORK_OUTPUT_DIR}/`)) tag = '，输出目录'
        else if (rel.startsWith(`${WORK_INPUT_DIR}/`)) tag = '，输入资料（只读）'
        lines.push(`- ${rel}（${formatSize(size)}${tag}）`)
      }
    }
  }
  walk(ws, '', 0)
  if (lines.length === 0) return '(工作区暂无文件)'
  return lines.join('\n')
}

const DIR_REF_MAX_FILES = 100
const DIR_REF_MAX_DEPTH = 4

/**
 * 若 @file: 引用指向工作区内的文件夹，返回注入给模型的文件夹内文件清单；否则（文件/不存在/越界）返回 null。
 */
export function describeWorkspaceDirRef(ws: string, relPath: string): string | null {
  if (!ws) return null
  const root = path.resolve(ws)
  const full = path.resolve(root, relPath)
  // 越界保护：只接受工作区内的目录
  if (full !== root && !full.startsWith(root + path.sep)) return null
  let stat: fs.Stats
  try {
    stat = fs.statSync(full)
  } catch (_e) {
    return null
  }
  if (!stat.isDirectory()) return null
  const relNorm = path.relative(root, full).replace(/\\/g, '/') || '.'
  const files: string[] = []
  let truncated = false
  const walk = (dir: string, relPrefix: string, depth: number): void => {
    if (truncated) return
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch (_e) {
      return
    }
    entries = entries
      .filter((e) => !IGNORE_WORKSPACE_ENTRIES.has(e.name) && !e.name.startsWith('.'))
      .sort((a, b) => {
        const ad = a.isDirectory() ? 0 : 1
        const bd = b.isDirectory() ? 0 : 1
        if (ad !== bd) return ad - bd
        return a.name.toLowerCase().localeCompare(b.name.toLowerCase())
      })
    for (const e of entries) {
      if (files.length >= DIR_REF_MAX_FILES) {
        truncated = true
        return
      }
      const rel = relPrefix ? `${relPrefix}/${e.name}` : e.name
      if (e.isDirectory()) {
        if (depth < DIR_REF_MAX_DEPTH) walk(path.join(dir, e.name), rel, depth + 1)
      } else if (e.isFile()) {
        files.push(rel)
      }
    }
  }
  walk(full, relNorm, 0)
  if (files.length === 0) return `[${relNorm}]（空文件夹，没有可读取的文件）`
  const lines = [
    `[${relNorm}]（文件夹${truncated ? `，文件较多，仅列出前 ${files.length} 个` : `，共 ${files.length} 个文件`}）`,
    ...files.map((f) => `- ${f}`),
    '以上为文件夹内文件清单，请用 read_file / grep 读取其中需要的文件。',
  ]
  return lines.join('\n')
}

/** 扫描文本中的 @file: 引用，汇总其中指向文件夹的清单块（无目录引用返回空串） */
export function buildDirRefsBlock(ws: string, text: string): string {
  if (!ws || !text) return ''
  const blocks: string[] = []
  const seen = new Set<string>()
  const re = /@file:([^\s]+)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    const ref = m[1]
    if (seen.has(ref)) continue
    seen.add(ref)
    const desc = describeWorkspaceDirRef(ws, ref)
    if (desc) blocks.push(desc)
  }
  return blocks.length ? `【引用文件夹清单】\n${blocks.join('\n\n')}` : ''
}

/** 从输入文档中提取本地图片引用路径（@file:图片路径 与旧版 Markdown 图片引用 ![alt](path)） */
export function extractInputImageRefs(content: string): string[] {
  const refs: string[] = []
  const add = (p: string) => {
    if (!p || /^(https?:|data:)/i.test(p)) return
    if (!refs.includes(p)) refs.push(p)
  }
  const mdRe = /!\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+["'][^"']*["'])?\s*\)/g
  let m: RegExpExecArray | null
  while ((m = mdRe.exec(content)) !== null) {
    add(m[1].trim())
  }
  const fileRe = /@file:([^\s]+)/g
  while ((m = fileRe.exec(content)) !== null) {
    const p = m[1].trim()
    if (/\.(png|jpe?g|gif|webp|bmp)$/i.test(p)) add(p)
  }
  return refs
}

function imageMimeOf(ext: string): string {
  return (
    {
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.gif': 'image/gif',
      '.webp': 'image/webp',
      '.bmp': 'image/bmp',
    } as Record<string, string>
  )[ext] || 'application/octet-stream'
}

/** 读取输入文档引用图片为 data URL（仅在模型支持视觉时真正附带） */
export function loadInputImages(
  ws: string,
  inputContent: string,
  supportsVision: boolean
): { dataUrls: string[]; totalRefs: number; skipped: number } {
  const refs = extractInputImageRefs(inputContent)
  if (refs.length === 0) return { dataUrls: [], totalRefs: 0, skipped: 0 }
  if (!supportsVision) return { dataUrls: [], totalRefs: refs.length, skipped: refs.length }
  const dataUrls: string[] = []
  let skipped = 0
  for (const ref of refs) {
    if (dataUrls.length >= MAX_INPUT_IMAGES) {
      skipped++
      continue
    }
    const abs = resolveWorkspaceFile(ws, ref)
    if (!abs || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      skipped++
      continue
    }
    const ext = path.extname(abs).toLowerCase()
    if (!IMAGE_EXT.has(ext)) {
      skipped++
      continue
    }
    try {
      const stat = fs.statSync(abs)
      if (stat.size > MAX_IMAGE_BYTES) {
        skipped++
        continue
      }
      const b64 = fs.readFileSync(abs).toString('base64')
      dataUrls.push(`data:${imageMimeOf(ext)};base64,${b64}`)
    } catch (_e) {
      skipped++
    }
  }
  return { dataUrls, totalRefs: refs.length, skipped }
}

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

/** 包装写类工具：禁止改输入文档、禁止写 output/ 之外；写成功后旧内容入历史并推送 file_changed */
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
      const outputRoot = normalizeWorkPath(path.join(ws, WORK_OUTPUT_DIR))
      const absNorm = normalizeWorkPath(abs)
      if (absNorm !== outputRoot && !absNorm.startsWith(outputRoot + path.sep)) {
        throw new Error(`工作模式只能写入 ${WORK_OUTPUT_DIR}/ 输出文件夹内的文件，禁止写入 ${relArg}`)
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
  const provider = cfg.provider || 'openai'
  const providerInfo = getProviderInfo(provider)
  const supportsVision =
    cfg.vision === true || (providerInfo?.capabilities || []).includes('vision')

  setWorkspace(ws)
  fs.mkdirSync(path.join(ws, WORK_OUTPUT_DIR), { recursive: true })
  const changed = new Map<string, WorkChangedFile>()
  const tools = buildWorkTools(ws, inputAbs, emit, changed)

  // 自动判定全量 / 增量：首次、输入无变化、大改或要求重做 → 全量；同一文档小改 → 只处理 diff
  const prev = loadWorkState(inputAbs)
  const decision = decideAnalysisMode(prev, inputContent)
  emit({ type: 'analysis_mode', mode: decision.mode, reason: decision.reason })

  // 输入文档里的本地截图：仅视觉模型真正附带；非视觉模型给出明确提示
  const images = loadInputImages(ws, inputContent, supportsVision)
  if (images.totalRefs > 0 && !supportsVision) {
    emit({
      type: 'warning',
      message: `当前模型不支持图片输入（无视觉能力），输入文档中的 ${images.totalRefs} 张截图不会被识别；请切换到支持视觉的模型或改为文字说明`,
    })
  } else if (supportsVision && images.skipped > 0) {
    emit({
      type: 'warning',
      message: `输入文档中有 ${images.skipped} 张图片未附带（文件不存在、格式不支持、超过 5MB 或超过 ${MAX_INPUT_IMAGES} 张上限）`,
    })
  }

  const listing = buildWorkspaceListing(ws, inputRel)
  let userContent: string
  if (prev && decision.mode === 'incremental' && decision.diff) {
    const diffText = formatLineDiff(decision.diff)
    const dirRefsBlock = buildDirRefsBlock(ws, diffText)
    userContent =
      `请按输入文档的最新改动，对受影响的工作区文档做最小修改；未列出的要求与文档保持不变。\n` +
      `输入文档路径（只读）：${inputRel}\n\n` +
      `【本次输入改动】（输入文档相对上次运行只改了以下内容）\n${diffText}\n\n` +
      `【上次运行摘要】\n${prev.summary || '(无)'}\n` +
      `【上次修改的文件】\n${prev.changed.length ? prev.changed.map((p) => `- ${p}`).join('\n') : '(无)'}\n\n` +
      `【工作区文件清单】\n${listing}\n\n` +
      `如需查看输入文档全文，可用 read_file 读取上述只读路径。` +
      (dirRefsBlock ? `\n\n${dirRefsBlock}` : '')
  } else {
    const dirRefsBlock = buildDirRefsBlock(ws, inputContent)
    userContent =
      `请阅读下面的输入文档，并按其内容/要求完成对工作区文档的编辑。\n` +
      `输入文档路径（只读）：${inputRel}\n\n` +
      `【工作区文件清单】\n${listing}\n\n` +
      `【输入文档内容开始】\n${inputContent}\n【输入文档内容结束】` +
      (dirRefsBlock ? `\n\n${dirRefsBlock}` : '')
  }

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

  const userMessage: TurnMessage = { role: 'user', content: userContent }
  if (images.dataUrls.length > 0) userMessage.images = images.dataUrls

  const messages = (await runTurn(
    {
      systemPrompt: buildSystemPrompt(decision.mode),
      messages: [userMessage],
      tools,
      provider,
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

  const changedList = Array.from(changed.values())
  // 仅成功运行后保存状态，供下次自动判断是否可增量；失败不覆盖上次状态
  saveWorkState(inputAbs, {
    input: inputContent,
    summary,
    changed: changedList.map((c) => c.path),
    mode: decision.mode,
    at: new Date().toISOString(),
  })

  emit({ type: 'done', changed: changedList, summary })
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
