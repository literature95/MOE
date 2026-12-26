// 获取提供商可用模型列表：调用各提供商兼容 OpenAI / Anthropic 的 GET /models 接口。
// 返回统一的 { id, name } 列表，name 优先使用接口返回的显示名，否则由 id 美化生成。
import { getProviderInfo } from './providers'

export interface ProviderModelOption {
  id: string
  name: string
}

export interface FetchProviderModelsResult {
  ok: boolean
  models: ProviderModelOption[]
  error: string
}

const TOKEN_CASE: Record<string, string> = {
  gpt: 'GPT',
  deepseek: 'DeepSeek',
  claude: 'Claude',
  gemini: 'Gemini',
  qwen: 'Qwen',
  glm: 'GLM',
  kimi: 'Kimi',
  llama: 'Llama',
  mistral: 'Mistral',
  grok: 'Grok',
  ernie: 'ERNIE',
  doubao: 'Doubao',
  moonshot: 'Moonshot',
  minimax: 'MiniMax',
  yi: 'Yi',
  baichuan: 'Baichuan',
  hunyuan: 'Hunyuan',
  spark: 'Spark',
  ai: 'AI',
  v: 'V',
  vs: 'VS',
  vl: 'VL',
  max: 'Max',
  pro: 'Pro',
  flash: 'Flash',
  lite: 'Lite',
  mini: 'Mini',
  turbo: 'Turbo',
  chat: 'Chat',
  reasoner: 'Reasoner',
  preview: 'Preview',
  latest: 'Latest',
  instruct: 'Instruct',
  vision: 'Vision',
  thinking: 'Thinking',
  coder: 'Coder',
  code: 'Code',
}

/** 本地 GGUF（llama.cpp 等）常把完整文件路径作为模型 id 返回，收敛为文件名 */
export function normalizeModelId(id: string): string {
  const raw = id.trim()
  if (!raw) return ''
  if (/^[a-zA-Z]:[\\/]/.test(raw) || raw.includes('\\') || /\.gguf$/i.test(raw)) {
    return raw.split(/[\\/]/).pop() || raw
  }
  return raw
}

/** 由模型 id 生成友好的显示名，如 deepseek-v4.1-flash → DeepSeek V4.1 Flash */
export function prettifyModelName(id: string): string {
  const base = normalizeModelId(id).replace(/\.gguf$/i, '')
  if (!base) return ''
  const tokens = base.split(/[-_\s]+/).filter(Boolean)
  const out: string[] = []
  for (const tok of tokens) {
    const lower = tok.toLowerCase()
    if (TOKEN_CASE[lower]) {
      out.push(TOKEN_CASE[lower])
    } else if (/^v?\d+(\.\d+)*[a-z]?$/i.test(tok)) {
      out.push(lower.startsWith('v') ? 'V' + tok.slice(1) : tok)
    } else if (/^\d{6,}$/.test(tok)) {
      // 日期型后缀原样保留
      out.push(tok)
    } else {
      out.push(tok.charAt(0).toUpperCase() + tok.slice(1))
    }
  }
  return out.join(' ')
}

function candidateUrls(baseUrl: string, apiFormat: string): string[] {
  const base = baseUrl.trim().replace(/\/+$/, '')
  if (!base) return []
  const alreadyV1 = /\/v1$/i.test(base)
  if (apiFormat === 'anthropic') {
    return alreadyV1 ? [`${base}/models`] : [`${base}/v1/models`]
  }
  return alreadyV1 ? [`${base}/models`] : [`${base}/models`, `${base}/v1/models`]
}

function extractModelItems(body: unknown): unknown[] {
  if (Array.isArray(body)) return body
  if (body && typeof body === 'object') {
    const b = body as Record<string, unknown>
    if (Array.isArray(b.data)) return b.data
    if (Array.isArray(b.models)) return b.models
  }
  return []
}

function normalizeModelItem(item: unknown): ProviderModelOption | null {
  if (typeof item === 'string') {
    const id = normalizeModelId(item)
    return id ? { id, name: prettifyModelName(id) } : null
  }
  if (item && typeof item === 'object') {
    const o = item as Record<string, unknown>
    const idRaw = o.id ?? o.model ?? o.name
    const id = typeof idRaw === 'string' ? normalizeModelId(idRaw) : ''
    if (!id) return null
    const nameRaw = o.display_name ?? o.displayName ?? (o.id ? o.name : undefined)
    const name = typeof nameRaw === 'string' && nameRaw.trim() ? nameRaw.trim() : prettifyModelName(id)
    return { id, name }
  }
  return null
}

export function parseModelListPayload(body: unknown): ProviderModelOption[] {
  const items = extractModelItems(body)
  const seen = new Set<string>()
  const out: ProviderModelOption[] = []
  for (const item of items) {
    const norm = normalizeModelItem(item)
    if (!norm || seen.has(norm.id)) continue
    seen.add(norm.id)
    out.push(norm)
  }
  out.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
  return out
}

export async function fetchProviderModels(opts: {
  provider?: string
  base_url?: string
  api_key?: string
}): Promise<FetchProviderModelsResult> {
  const provider = (opts.provider || 'openai').trim()
  const info = getProviderInfo(provider)
  const baseUrl = (opts.base_url || info?.base_url || '').trim()
  const apiKey = (opts.api_key || '').trim()
  if (!baseUrl) return { ok: false, models: [], error: '缺少 Base URL' }

  const apiFormat = info?.api_format || 'openai_chat'
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (apiFormat === 'anthropic') {
    headers['anthropic-version'] = '2023-06-01'
    if (apiKey) headers['x-api-key'] = apiKey
  } else if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`
  }

  const urls = candidateUrls(baseUrl, apiFormat)
  let lastError = ''
  for (const url of urls) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 15000)
    try {
      const resp = await fetch(url, { method: 'GET', headers, signal: controller.signal })
      if (!resp.ok) {
        const errText = await resp.text().catch(() => '')
        lastError = `HTTP ${resp.status}: ${errText.slice(0, 300)}`
        // 仅在 404/405 时尝试下一个候选地址
        if ((resp.status === 404 || resp.status === 405) && url !== urls[urls.length - 1]) continue
        return { ok: false, models: [], error: lastError }
      }
      const data = (await resp.json().catch(() => null)) as unknown
      const models = parseModelListPayload(data)
      if (models.length === 0) {
        return { ok: false, models: [], error: '接口未返回任何模型' }
      }
      return { ok: true, models, error: '' }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      lastError = msg.includes('abort') ? '请求超时' : `网络错误: ${msg}`
    } finally {
      clearTimeout(timer)
    }
  }
  return { ok: false, models: [], error: lastError || '获取模型列表失败' }
}
