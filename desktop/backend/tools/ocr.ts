// 内置 OCR：Xiaomi-OCR-0 本地推理接入。
// 移植自官方 skills/xiaomi-ocr/mcp_ocr_server.py 的提示词/解码参数/回环约束，
// 推理由本机 SGLang / vLLM（OpenAI 兼容 /v1）或 Ollama（/api/generate）提供，
// 不发送任何图片到云端。无本地模型时工具返回明确的安装提示，不影响其他功能。
import fs from 'fs'
import os from 'os'
import path from 'path'
import { fetch as undiciFetch, Agent } from 'undici'
import { readJson, writeJson } from '../store/io'
import type { ToolDef } from '../types'
import { _resolve } from './workspace'

export interface OcrConfig {
  /** 本地推理端点，必须指向回环地址 */
  baseUrl: string
  /** 模型名；SGLang/vLLM 默认 SeerRay-Lab/Xiaomi-OCR-0，Ollama 默认 longwayxu/xiaomi-ocr-0:bf16 */
  model: string
  backend: 'openai' | 'ollama'
  maxTokens: number
  temperature: number
}

const DEFAULT_BASE = 'http://127.0.0.1:8000/v1'
const DEFAULT_MODEL = 'SeerRay-Lab/Xiaomi-OCR-0'
const DEFAULT_OLLAMA_MODEL = 'longwayxu/xiaomi-ocr-0:bf16'
const MAX_IMAGE_BYTES = 12 * 1024 * 1024

export const DEFAULT_OCR_CONFIG: OcrConfig = {
  baseUrl: DEFAULT_BASE,
  model: DEFAULT_MODEL,
  backend: 'openai',
  maxTokens: 4096,
  temperature: 0,
}

/** 官方提示词（保持英文原文，避免改变模型的输出风格） */
export const OCR_PROMPTS = {
  document:
    'Extract all information from the main body of the document image and represent it in markdown format, ignoring headers and footers. Tables should be expressed in OTSL format, formulas in the document should be represented using LATEX format, and the parsing should be organized according to the reading order.',
  text: 'Extract the text in the image.',
  table: 'Parse the table in the image into OTSL.',
  formula: 'Identify the formula in the image and represent it using LATEX format.',
} as const

export function getOcrConfigPath(): string {
  return process.env.MOE_OCR_CONFIG_PATH || path.join(os.homedir(), '.moe', 'ocr.json')
}

/** 允许的配置覆盖：环境变量优先，便于打包/测试/多实例部署 */
export function loadOcrConfig(): OcrConfig {
  const stored = readJson<Partial<OcrConfig>>(getOcrConfigPath(), {})
  const backend = (process.env.MOE_OCR_BACKEND || stored.backend || 'openai') === 'ollama'
    ? 'ollama'
    : 'openai'
  const config: OcrConfig = {
    baseUrl: process.env.MOE_OCR_BASE_URL || stored.baseUrl || DEFAULT_BASE,
    model:
      process.env.MOE_OCR_MODEL ||
      stored.model ||
      (backend === 'ollama' ? DEFAULT_OLLAMA_MODEL : DEFAULT_MODEL),
    backend,
    maxTokens: Number(process.env.MOE_OCR_MAX_TOKENS || stored.maxTokens || 4096),
    temperature: Number(process.env.MOE_OCR_TEMPERATURE ?? stored.temperature ?? 0),
  }
  // 环境变量可能来自不可信宿主（如远端面板），读取时同样拒绝非回环端点
  assertLoopbackUrl(config.baseUrl)
  config.maxTokens = Math.max(256, Math.min(16384, Math.floor(config.maxTokens) || 4096))
  config.temperature = Math.max(0, Math.min(1, config.temperature || 0))
  return config
}

export function saveOcrConfig(patch: Partial<OcrConfig>): OcrConfig {
  const current = loadOcrConfig()
  const next: OcrConfig = {
    ...current,
    ...patch,
    backend: patch.backend === 'ollama' ? 'ollama' : patch.backend === 'openai' ? 'openai' : current.backend,
  }
  assertLoopbackUrl(next.baseUrl)
  writeJson(getOcrConfigPath(), next)
  return next
}

/** 与官方实现一致：只允许本机 http 端点，防止图片/凭据被发到外部服务 */
export function assertLoopbackUrl(base: string): void {
  let url: URL
  try {
    url = new URL(base)
  } catch {
    throw new Error('OCR 端点必须是合法的 http://127.0.0.1 URL')
  }
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '::1'].includes(url.hostname)) {
    throw new Error('OCR 端点只允许本机 http://127.0.0.1，模型请求不得离开本机')
  }
}

/** 构造 OpenAI 兼容请求体（官方 _chat 的参数逐项对齐） */
export function buildOcrPayload(
  imageBase64: string,
  mime: string,
  prompt: string,
  config: OcrConfig,
  maxTokens: number
): Record<string, unknown> {
  return {
    model: config.model,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: `data:${mime};base64,${imageBase64}` } },
          { type: 'text', text: prompt },
        ],
      },
    ],
    max_tokens: maxTokens,
    temperature: config.temperature,
    top_p: 0.8,
    presence_penalty: 0,
    repetition_penalty: 1,
    chat_template_kwargs: { enable_thinking: false },
  }
}

/** 官方 Ollama 路径：非思考模板 + 原始 generate 调用 */
export function buildOllamaPrompt(prompt: string): string {
  return `<|im_start|>user\n[img-0]${prompt.trim()}<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n`
}

export function detectMime(buf: Buffer): string {
  if (buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png'
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'
  if (buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp'
  if (buf.length > 6 && (buf.toString('ascii', 0, 6) === 'GIF87a' || buf.toString('ascii', 0, 6) === 'GIF89a')) return 'image/gif'
  return 'image/png'
}

function ocrPrompt(task: string, question?: string, fields?: string[]): string {
  switch (task) {
    case 'text': return OCR_PROMPTS.text
    case 'table': return OCR_PROMPTS.table
    case 'formula': return OCR_PROMPTS.formula
    case 'kie': {
      if (!fields?.length) {
        return 'Extract the key information from the document image as a JSON object. Use concise field names. Return JSON only; use an empty string for missing values.'
      }
      return `Extract key information in the image\n\nPlease output the key information in JSON format according to the following schema:\n${JSON.stringify(fields)}`
    }
    case 'vqa': {
      if (!question?.trim()) throw new Error('vqa 任务需要 question 参数')
      return `${question.trim()}\nAnswer the question using a single word or phrase.`
    }
    case 'page':
    default:
      return OCR_PROMPTS.document
  }
}

export interface OcrSource {
  image_path?: string
  image_base64?: string
  image_url?: string
}

async function readImage(source: OcrSource): Promise<{ bytes: Buffer; mime: string }> {
  let bytes: Buffer | null = null
  if (source.image_path) {
    const full = _resolve(String(source.image_path))
    bytes = fs.readFileSync(full)
  } else if (source.image_url) {
    const url = new URL(String(source.image_url))
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('image_url 仅支持 http/https')
    const res = await undiciFetch(url.toString(), { dispatcher: localAgent, signal: AbortSignal.timeout(30000) })
    if (!res.ok) throw new Error(`下载图片失败：HTTP ${res.status}`)
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.length > MAX_IMAGE_BYTES) throw new Error('图片超过 12MB 上限')
    bytes = buf
  } else if (source.image_base64) {
    const raw = String(source.image_base64).replace(/^data:[^,]+,/, '')
    bytes = Buffer.from(raw, 'base64')
  }
  if (!bytes || !bytes.length) throw new Error('请提供 image_path / image_base64 / image_url 之一')
  if (bytes.length > MAX_IMAGE_BYTES) throw new Error('图片超过 12MB 上限')
  return { bytes, mime: detectMime(bytes) }
}

// 本地推理专用 dispatcher：绕过全局代理（HTTPS_PROXY 等），确保请求只走回环
const localAgent = new Agent()

export interface OcrResult {
  text: string
  task: string
  model: string
  usage?: Record<string, unknown>
  elapsed_ms: number
}

/** 调用本机 Xiaomi-OCR-0 推理服务 */
export async function runOcr(
  source: OcrSource,
  task = 'page',
  options: { question?: string; fields?: string[]; prompt?: string; maxTokens?: number } = {}
): Promise<OcrResult> {
  const config = loadOcrConfig()
  const prompt = options.prompt || ocrPrompt(task, options.question, options.fields)
  const maxTokens = Math.max(256, Math.min(16384, Math.floor(options.maxTokens || config.maxTokens)))
  const { bytes, mime } = await readImage(source)
  const base64 = bytes.toString('base64')
  const started = Date.now()
  const base = config.baseUrl.replace(/\/+$/, '')
  let text = ''
  let usage: Record<string, unknown> | undefined

  if (config.backend === 'ollama') {
    const root = base.replace(/\/chat\/completions$/, '').replace(/\/v1$/, '').replace(/\/api$/, '')
    const res = await undiciFetch(`${root}/api/generate`, {
      method: 'POST',
      dispatcher: localAgent,
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(600000),
      body: JSON.stringify({
        model: config.model,
        prompt: buildOllamaPrompt(prompt),
        images: [base64],
        raw: true,
        stream: false,
        truncate: false,
        options: {
          temperature: config.temperature,
          repeat_penalty: 1,
          seed: 0,
          num_ctx: 32768,
          num_predict: maxTokens,
        },
      }),
    })
    const data = (await res.json()) as Record<string, unknown>
    if (!res.ok || data.error) throw new Error(`Ollama OCR 失败：${String(data.error || `HTTP ${res.status}`)}`)
    if (data.done_reason === 'length') throw new Error(`模型输出被截断（max_tokens=${maxTokens}），请调高上限或减小图片`)
    text = String(data.response || '').trim()
    usage = {
      prompt_tokens: data.prompt_eval_count || 0,
      completion_tokens: data.eval_count || 0,
    }
  } else {
    const res = await undiciFetch(`${base}/chat/completions`, {
      method: 'POST',
      dispatcher: localAgent,
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(600000),
      body: JSON.stringify(buildOcrPayload(base64, mime, prompt, config, maxTokens)),
    })
    const data = (await res.json()) as Record<string, unknown>
    const choices = Array.isArray(data.choices) ? data.choices : []
    const message = choices[0] && typeof choices[0] === 'object'
      ? (choices[0] as Record<string, unknown>).message
      : undefined
    const content = message && typeof message === 'object'
      ? (message as Record<string, unknown>).content
      : undefined
    if (!res.ok) throw new Error(`本地 OCR 服务返回 HTTP ${res.status}：${JSON.stringify(data).slice(0, 300)}`)
    if (Array.isArray(content)) {
      text = content.map((p) => (p && typeof p === 'object' ? String((p as Record<string, unknown>).text || '') : String(p))).join('').trim()
    } else {
      text = String(content || '').trim()
    }
    if (choices[0] && (choices[0] as Record<string, unknown>).finish_reason === 'length') {
      throw new Error(`模型输出被截断（max_tokens=${maxTokens}），请调高上限或减小图片`)
    }
    usage = (data.usage as Record<string, unknown>) || undefined
  }
  if (!text) throw new Error('OCR 模型返回空内容')
  return { text, task, model: config.model, usage, elapsed_ms: Date.now() - started }
}

/** 健康检查：仅探测本机端点，不下载模型 */
export async function probeOcrStatus(): Promise<{
  configured: boolean
  reachable: boolean
  base_url: string
  model: string
  backend: string
  hint: string
}> {
  const config = loadOcrConfig()
  const hint =
    config.backend === 'ollama'
      ? '安装 Ollama 后执行：ollama pull longwayxu/xiaomi-ocr-0:bf16，并保持本机服务运行'
      : '启动本地服务：python -m sglang.launch_server --model-path SeerRay-Lab/Xiaomi-OCR-0 --host 127.0.0.1 --port 8000 --context-length 16384（或用 vLLM）'
  try {
    const root = config.baseUrl.replace(/\/chat\/completions$/, '').replace(/\/v1$/, '').replace(/\/api$/, '')
    const url = config.backend === 'ollama' ? `${root}/api/tags` : `${config.baseUrl.replace(/\/+$/, '')}/models`
    const res = await undiciFetch(url, { dispatcher: localAgent, signal: AbortSignal.timeout(2500) })
    return {
      configured: true,
      reachable: res.ok,
      base_url: config.baseUrl,
      model: config.model,
      backend: config.backend,
      hint: res.ok ? '' : hint,
    }
  } catch {
    return {
      configured: true,
      reachable: false,
      base_url: config.baseUrl,
      model: config.model,
      backend: config.backend,
      hint,
    }
  }
}

const sourceSchema = {
  image_path: { type: 'string', description: '工作区内的图片路径（相对路径）' },
  image_base64: { type: 'string', description: '图片 base64（可带 data: 前缀）' },
  image_url: { type: 'string', description: 'http(s) 图片 URL（最大 12MB）' },
}

export const OCR_TOOLS: ToolDef[] = [
  {
    name: 'ocr_status',
    description: '检查 Xiaomi-OCR-0 本地推理服务是否就绪；未就绪时返回安装命令。',
    parameters: { type: 'object', properties: {} },
    category: 'system',
    planSafe: true,
    isReadOnly: () => true,
    async invoke() {
      const s = await probeOcrStatus()
      return JSON.stringify(s, null, 2)
    },
  },
  {
    name: 'ocr_image',
    description:
      '用 Xiaomi-OCR-0 识别图片文字：默认整页解析为 Markdown（表格 OTSL、公式 LaTeX），也可提取纯文本/表格/公式。图片与模型都只在本机处理。',
    parameters: {
      type: 'object',
      properties: {
        ...sourceSchema,
        task: { type: 'string', enum: ['page', 'text', 'table', 'formula'], default: 'page' },
        prompt: { type: 'string', description: '自定义提示词（覆盖 task 内置提示词）' },
        max_tokens: { type: 'number', description: `最大输出 token（默认 ${DEFAULT_OCR_CONFIG.maxTokens}）` },
      },
    },
    category: 'system',
    planSafe: true,
    isReadOnly: () => true,
    visualInput: true,
    getPath: (args) => (args.image_path ? String(args.image_path) : null),
    async invoke(args) {
      const r = await runOcr(args as OcrSource, String(args.task || 'page'), {
        prompt: args.prompt ? String(args.prompt) : undefined,
        maxTokens: args.max_tokens ? Number(args.max_tokens) : undefined,
      })
      return r.text
    },
  },
  {
    name: 'ocr_kie',
    description: '用 Xiaomi-OCR-0 从图片中提取关键信息，按指定字段输出 JSON。',
    parameters: {
      type: 'object',
      properties: {
        ...sourceSchema,
        fields: { type: 'array', items: { type: 'string' }, description: '要提取的字段名列表' },
        max_tokens: { type: 'number' },
      },
    },
    category: 'system',
    planSafe: true,
    isReadOnly: () => true,
    visualInput: true,
    getPath: (args) => (args.image_path ? String(args.image_path) : null),
    async invoke(args) {
      const r = await runOcr(args as OcrSource, 'kie', {
        fields: Array.isArray(args.fields) ? args.fields.map(String) : undefined,
        maxTokens: args.max_tokens ? Number(args.max_tokens) : undefined,
      })
      return r.text
    },
  },
  {
    name: 'ocr_vqa',
    description: '针对图片内容提问，由 Xiaomi-OCR-0 给出简短回答（文档视觉问答）。',
    parameters: {
      type: 'object',
      properties: {
        ...sourceSchema,
        question: { type: 'string', description: '要问的问题' },
      },
      required: ['question'],
    },
    category: 'system',
    planSafe: true,
    isReadOnly: () => true,
    visualInput: true,
    getPath: (args) => (args.image_path ? String(args.image_path) : null),
    async invoke(args) {
      const r = await runOcr(args as OcrSource, 'vqa', { question: String(args.question || '') })
      return r.text
    },
  },
]
