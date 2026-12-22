// 模型调用：零框架，原生 fetch 调 OpenAI/Anthropic 流式 API
// 替代 backend/models/base.py 的 LangChain ChatOpenAI/ChatAnthropic
// SSE 解析复用前端 api.ts 的 fetch + ReadableStream reader + 'data: ' 行解析模式
import { getProviderInfo } from './providers'
import type { ApiFormat } from './providers'
import type { ToolDef } from '../types'

// ===== 类型定义 =====

interface LLMMessage {
  role: string
  content?: string
  /** 多模态图片 data URL（OpenAI/Anthropic 各自转换） */
  images?: string[]
  tool_calls?: Array<{
    id: string
    type: string
    function: { name: string; arguments: string }
  }>
  tool_call_id?: string
  [key: string]: unknown
}

/** 把带 images 的消息转成 OpenAI 兼容 wire 格式（content 数组含 image_url） */
export function toOpenAIWireMessages(messages: LLMMessage[]): Array<Record<string, unknown>> {
  return messages.map((m) => {
    const wire: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(m)) {
      if (k === 'images') continue
      wire[k] = v
    }
    if (m.role === 'user' && m.images && m.images.length) {
      const parts: Array<Record<string, unknown>> = []
      if (m.content) parts.push({ type: 'text', text: m.content })
      for (const url of m.images) {
        parts.push({ type: 'image_url', image_url: { url } })
      }
      wire.content = parts
    }
    return wire
  })
}

interface ToolCall {
  id: string
  name: string
  args: Record<string, unknown>
}

type StopReason = 'stop' | 'length' | 'tool_calls' | 'error' | 'aborted'

function parseRetryAfterMs(value: string | null): number | undefined {
  if (!value) return undefined
  const raw = value.trim()
  if (/^\d+$/.test(raw)) return Math.max(0, Number(raw) * 1000)
  const at = Date.parse(raw)
  if (Number.isFinite(at)) return Math.max(0, at - Date.now())
  return undefined
}

// T1.2 真实用量：流式响应末尾的 usage（OpenAI 顶层/choice.usage；Anthropic message_delta.message.usage）
interface LLMUsage {
  promptTokens: number
  completionTokens: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
}

type LLMEvent =
  | { type: 'token'; content: string }
  | { type: 'complete'; content: string; tool_calls: ToolCall[]; stopReason: StopReason; usage?: LLMUsage }

interface LLM {
  apiFormat: string
  astream: (
    messages: LLMMessage[],
    tools?: ToolDef[],
    signal?: AbortSignal
  ) => AsyncGenerator<LLMEvent>
}

interface LLMConfig {
  provider?: string
  base_url?: string
  api_key?: string
  model?: string
  temperature?: number
  max_tokens?: number
  /** 六时钟打点回调（可选；仅 agent 主循环采集延迟时传入） */
  onHeaders?: () => void
  onFirstToken?: () => void
  [key: string]: unknown
}

// ===== Tool parameters JSON Schema 规范化 =====

/**
 * 把 ToolDef.parameters 规范化为合法 JSON Schema（防止 OpenAI 400: schema must be a JSON Schema of type object）。
 * 问题：某些工具声明 `parameters: {}`，缺少 `type` / `properties` 字段，API 端反序列化为 `type: null` 拒绝。
 * 规则：
 *   - 空对象 {} → { type: 'object', properties: {}, required: [] }
 *   - 缺 type → 补 type: 'object'
 *   - 缺 properties → 补 properties: {}
 *   - 缺 required → 补 required: []（如 properties 非空则按 key 列表推导，否则空数组）
 * 所有 provider（OpenAI / Anthropic）共用，统一在发送前规范化。
 */
function normalizeParameters(raw: Record<string, unknown> | undefined): Record<string, unknown> {
  const schema = raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {}
  if (!('type' in schema)) schema.type = 'object'
  if (!('properties' in schema)) schema.properties = {}
  if (!('required' in schema)) {
    const props = schema.properties
    schema.required =
      props && typeof props === 'object' && !Array.isArray(props)
        ? Object.keys(props).filter((k) => (props as Record<string, unknown>)[k] !== undefined)
        : []
  }
  return schema
}

// ===== undici 全局 Dispatcher（代理/超时配置）=====

let _dispatcherConfigured = false

function configureDispatcher(config?: {
  proxy?: string
  connectTimeout?: number
  headersTimeout?: number
}): void {
  if (_dispatcherConfigured) return
  _dispatcherConfigured = true
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { setGlobalDispatcher, Agent } = require('undici')
    const opts: Record<string, unknown> = {
      connectTimeout: config?.connectTimeout ?? 30000,
      headersTimeout: config?.headersTimeout ?? 60000,
    }
    if (config?.proxy) opts.proxy = config.proxy
    setGlobalDispatcher(new Agent(opts))
  } catch (_e) {
    // undici 不可用时静默降级到默认 fetch 行为
  }
}

// ===== LLM 工厂 =====

function getLLM(config: LLMConfig): LLM {
  const provider = config.provider || 'openai'
  const info = getProviderInfo(provider) || { api_format: 'openai_chat' as ApiFormat }
  const baseUrl = config.base_url || (info as { base_url?: string }).base_url || ''
  const apiKey = config.api_key || ''
  const model = config.model || (info as { default_model?: string }).default_model || 'gpt-4o'
  const temperature = config.temperature ?? 0.7
  const apiFormat = (info as { api_format?: ApiFormat }).api_format || 'openai_chat'
  const maxTokens = config.max_tokens

  return {
    apiFormat,
    astream: async function* (messages, tools, signal) {
      const opts = { baseUrl, apiKey, model, temperature, maxTokens, messages, tools, signal }
      if (apiFormat === 'anthropic') {
        yield* _streamAnthropic({ ...opts, onHeaders: config.onHeaders, onFirstToken: config.onFirstToken })
      } else {
        yield* _streamOpenAI({ ...opts, onHeaders: config.onHeaders, onFirstToken: config.onFirstToken })
      }
    },
  }
}

// ===== OpenAI 格式流式调用 =====

interface StreamConfig {
  baseUrl: string
  apiKey: string
  model: string
  temperature: number
  maxTokens?: number
  messages: LLMMessage[]
  tools?: ToolDef[]
  signal?: AbortSignal
  onHeaders?: () => void
  onFirstToken?: () => void
}

async function* _streamOpenAI(cfg: StreamConfig): AsyncGenerator<LLMEvent> {
  const { baseUrl, apiKey, model, temperature, maxTokens, messages, tools, signal, onHeaders, onFirstToken } = cfg
  let firstTokenFired = false
  const markFirstToken = (): void => {
    if (!firstTokenFired) {
      firstTokenFired = true
      onFirstToken?.()
    }
  }
  const url = `${baseUrl.replace(/\/$/, '')}/chat/completions`
  const body: {
    model: string
    messages: Array<Record<string, unknown>>
    temperature: number
    stream: boolean
    max_tokens?: number
    tools?: Array<{ type: string; function: { name: string; description: string; parameters: Record<string, unknown> } }>
  } = {
    model,
    messages: toOpenAIWireMessages(messages),
    temperature,
    stream: true,
  }
  if (maxTokens) body.max_tokens = maxTokens
  if (tools && tools.length) {
    // 工具名规范化 + 诊断：OpenAI/DeepSeek 要求 ^[a-zA-Z0-9_-]{1,64}$（不含连续下划线/开头结尾下划线）
    const badNames = tools.filter((t) => !/^[a-zA-Z0-9_-]{1,64}$/.test(t.name))
    if (badNames.length) {
      console.warn('[llm] WARNING: 工具名不符合 OpenAI 规范，已跳过:', badNames.map((t) => t.name))
    }
    body.tools = tools
      .filter((t) => /^[a-zA-Z0-9_-]{1,64}$/.test(t.name))
      .map((t) => ({
        type: 'function',
        function: { name: t.name, description: t.description, parameters: normalizeParameters(t.parameters) },
      }))
  }

  const resp = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
    signal,
  })

  onHeaders?.()
  if (!resp.ok) {
    const errText = await resp.text().catch(() => '')
    const err = new Error(`OpenAI API ${resp.status}: ${errText.slice(0, 500)}`) as Error & {
      status?: number
      retryAfterMs?: number
    }
    err.status = resp.status
    const retryAfterMs = parseRetryAfterMs(resp.headers.get('retry-after'))
    if (retryAfterMs !== undefined) err.retryAfterMs = retryAfterMs
    throw err
  }

  const reader = resp.body!.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let fullContent = ''
  let finishReason: string | null = null
  // tool_calls 按 index 累积：流式 delta 按 index 分片返回 name/args
  const tcAccum: Record<number, { id: string; name: string; argsStr: string }> = {}
  // T1.2 真实用量：OpenAI 流式在最后一帧返回顶层 usage（choices 为空），兼容部分服务挂在 choices[0].usage
  let usage: LLMUsage | null = null

  while (true) {
    if (signal?.aborted) {
      await reader.cancel().catch(() => {})
      break
    }
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    const lines = buffer.split('\n')
    buffer = lines.pop() || ''
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed.startsWith('data:')) continue
      const data = trimmed.slice(5).trim()
      if (data === '[DONE]') continue
      let json: { usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } }; choices?: Array<{ delta?: { content?: string; tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }> }; finish_reason?: string; usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } } }> }
      try {
        json = JSON.parse(data)
      } catch (_e) {
        continue
      }
      // usage 帧（choices 为空）：提取后再按原逻辑跳过
      const rawUsage = json.usage || (json.choices && json.choices[0] && json.choices[0].usage)
      if (rawUsage && typeof rawUsage.prompt_tokens === 'number') {
        usage = {
          promptTokens: rawUsage.prompt_tokens,
          completionTokens: rawUsage.completion_tokens || 0,
          cacheReadTokens: rawUsage.prompt_tokens_details?.cached_tokens,
        }
      }
      const choice = json.choices && json.choices[0]
      if (!choice) continue
      const delta = choice.delta || {}

      // finish_reason（最后一个非空值生效）
      if (typeof choice.finish_reason === 'string' && choice.finish_reason) {
        finishReason = choice.finish_reason
      }

      // token
      if (typeof delta.content === 'string' && delta.content) {
        markFirstToken()
        fullContent += delta.content
        yield { type: 'token', content: delta.content }
      }
      // tool_calls 分片（按 index 累积 name + arguments）
      if (Array.isArray(delta.tool_calls) && delta.tool_calls.length) {
        markFirstToken()
        for (const tc of delta.tool_calls) {
          const idx = tc.index ?? 0
          if (!tcAccum[idx]) tcAccum[idx] = { id: '', name: '', argsStr: '' }
          if (tc.id) tcAccum[idx].id = tc.id
          if (tc.function) {
            if (tc.function.name) tcAccum[idx].name = tc.function.name
            if (tc.function.arguments) tcAccum[idx].argsStr += tc.function.arguments
          }
        }
      }
    }
  }

  // 组装最终 tool_calls
  const toolCalls: ToolCall[] = Object.keys(tcAccum)
    .sort((a, b) => Number(a) - Number(b))
    .map((idx) => {
      const tc = tcAccum[Number(idx)]
      let args: Record<string, unknown> = {}
      try {
        args = tc.argsStr ? JSON.parse(tc.argsStr) : {}
      } catch {
        // 解析失败：args 留空，由 Layer 2 校验层报错（见 TURN-BASED-LOOP.md §6.2）
      }
      return { id: tc.id, name: tc.name, args }
    })

  if (signal?.aborted) finishReason = 'aborted'
  const stopReason: StopReason =
    finishReason === 'length'
      ? 'length'
      : finishReason === 'tool_calls'
        ? 'tool_calls'
        : finishReason === 'aborted'
          ? 'aborted'
          : 'stop'

  yield { type: 'complete', content: fullContent, tool_calls: toolCalls, stopReason, usage: usage ?? undefined }
}

// ===== Anthropic 格式流式调用 =====

async function* _streamAnthropic(cfg: StreamConfig): AsyncGenerator<LLMEvent> {
  const { baseUrl, apiKey, model, temperature, maxTokens, messages, tools, signal, onHeaders, onFirstToken } = cfg
  let firstTokenFired = false
  const markFirstToken = (): void => {
    if (!firstTokenFired) {
      firstTokenFired = true
      onFirstToken?.()
    }
  }
  const url = `${baseUrl.replace(/\/$/, '')}/v1/messages`

  // Anthropic 格式：system 单独字段，messages 只含 user/assistant
  let systemText = ''
  const convertedMessages: Array<Record<string, unknown>> = []
  for (const m of messages) {
    if (m.role === 'system') {
      systemText += (systemText ? '\n' : '') + (m.content || '')
    } else if (m.role === 'tool') {
      // OpenAI tool 结果 → Anthropic user/tool_result
      convertedMessages.push({
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: m.tool_call_id || '', content: m.content || '' }],
      })
    } else if (m.role === 'assistant' && m.tool_calls) {
      // assistant 带 tool_calls → content 数组
      const content: Array<Record<string, unknown>> = []
      if (m.content) content.push({ type: 'text', text: m.content })
      for (const tc of m.tool_calls) {
        content.push({
          type: 'tool_use',
          id: tc.id || '',
          name: tc.function.name || '',
          input: (() => {
            try {
              return JSON.parse(tc.function.arguments)
            } catch (_e) {
              return {}
            }
          })(),
        })
      }
      convertedMessages.push({ role: 'assistant', content })
    } else if (m.role === 'user' && m.images && m.images.length) {
      // 用户消息带图片 → Anthropic text + image 块
      const content: Array<Record<string, unknown>> = []
      if (m.content) content.push({ type: 'text', text: m.content })
      for (const url of m.images) {
        const match = /^data:([^;]+);base64,(.+)$/.exec(url)
        if (match) {
          content.push({
            type: 'image',
            source: { type: 'base64', media_type: match[1], data: match[2] },
          })
        }
      }
      convertedMessages.push({ role: 'user', content })
    } else {
      convertedMessages.push({ role: m.role, content: m.content || '' })
    }
  }

  const body: {
    model: string
    messages: Array<Record<string, unknown>>
    max_tokens: number
    temperature: number
    stream: boolean
    system?: string
    tools?: Array<Record<string, unknown>>
  } = {
    model,
    messages: convertedMessages,
    // 默认 8192，可通过 config.max_tokens 覆盖（长输出场景）
    max_tokens: maxTokens ?? 8192,
    temperature,
    stream: true,
  }
  if (systemText) body.system = systemText
  if (tools && tools.length) {
    // 工具名规范化 + 诊断（同 OpenAI 链路：Anthropic 同样限制字母数字 _-）
    const badNames = tools.filter((t) => !/^[a-zA-Z0-9_-]{1,64}$/.test(t.name))
    if (badNames.length) {
      console.warn('[llm] WARNING: 工具名不符合规范，已跳过:', badNames.map((t) => t.name))
    }
    body.tools = tools
      .filter((t) => /^[a-zA-Z0-9_-]{1,64}$/.test(t.name))
      .map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: normalizeParameters(t.parameters),
      }))
  }

  const resp = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify(body),
    signal,
  })

  onHeaders?.()
  if (!resp.ok) {
    const errText = await resp.text().catch(() => '')
    const err = new Error(`Anthropic API ${resp.status}: ${errText.slice(0, 500)}`) as Error & {
      status?: number
      retryAfterMs?: number
    }
    err.status = resp.status
    const retryAfterMs = parseRetryAfterMs(resp.headers.get('retry-after'))
    if (retryAfterMs !== undefined) err.retryAfterMs = retryAfterMs
    throw err
  }

  const reader = resp.body!.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let fullContent = ''
  let stopReason: StopReason = 'stop'
  // T1.2 真实用量：Anthropic 在 message_delta 帧的 message.usage 里返回完整计数（顶层 usage 仅 output_tokens）
  let usage: LLMUsage | null = null
  // Anthropic 按 content_block index 累积 tool_use
  const tcAccum: Record<number, { id: string; name: string; argsStr: string }> = {}
  let currentIndex = 0

  while (true) {
    if (signal?.aborted) {
      await reader.cancel().catch(() => {})
      stopReason = 'aborted'
      break
    }
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    const lines = buffer.split('\n')
    buffer = lines.pop() || ''
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed.startsWith('data:')) continue
      const data = trimmed.slice(5).trim()
      if (!data) continue
      let json: {
        type?: string
        index?: number
        content_block?: { type?: string; id?: string; name?: string }
        delta?: { type?: string; text?: string; partial_json?: string; stop_reason?: string }
        message?: { usage?: Record<string, number> }
        usage?: Record<string, number>
      }
      try {
        json = JSON.parse(data)
      } catch (_e) {
        continue
      }
      const evtType = json.type

      if (evtType === 'message_delta') {
        const delta = json.delta || {}
        if (delta.stop_reason === 'max_tokens') {
          stopReason = 'length'
        } else if (delta.stop_reason === 'tool_use') {
          stopReason = 'tool_calls'
        }
        const mu = json.message?.usage || json.usage
        if (mu && typeof mu.input_tokens === 'number') {
          usage = {
            promptTokens: mu.input_tokens,
            completionTokens: mu.output_tokens || 0,
            cacheReadTokens: mu.cache_read_input_tokens,
            cacheWriteTokens: mu.cache_creation_input_tokens,
          }
        }
      } else if (evtType === 'content_block_start') {
        currentIndex = json.index ?? 0
        const block = json.content_block || {}
        if (block.type === 'tool_use') {
          tcAccum[currentIndex] = { id: block.id || '', name: block.name || '', argsStr: '' }
        }
      } else if (evtType === 'content_block_delta') {
        const delta = json.delta || {}
        if (delta.type === 'text_delta' && delta.text) {
          markFirstToken()
          fullContent += delta.text
          yield { type: 'token', content: delta.text }
        } else if (delta.type === 'input_json_delta' && delta.partial_json) {
          markFirstToken()
          if (tcAccum[currentIndex]) {
            tcAccum[currentIndex].argsStr += delta.partial_json
          }
        }
      }
    }
  }

  const toolCalls: ToolCall[] = Object.keys(tcAccum)
    .sort((a, b) => Number(a) - Number(b))
    .map((idx) => {
      const tc = tcAccum[Number(idx)]
      let args: Record<string, unknown> = {}
      try {
        args = tc.argsStr ? JSON.parse(tc.argsStr) : {}
      } catch {
        // 解析失败：args 留空，由 Layer 2 校验层报错（见 TURN-BASED-LOOP.md §6.2）
      }
      return { id: tc.id, name: tc.name, args }
    })

  yield { type: 'complete', content: fullContent, tool_calls: toolCalls, stopReason, usage: usage ?? undefined }
}

export { getLLM, configureDispatcher }
export type { LLMMessage, ToolCall, ToolDef, LLMEvent, LLM, LLMConfig, LLMUsage }
