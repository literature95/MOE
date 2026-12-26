// 任务级模型配置解析：任务自带 llm 覆盖优先，否则取 config.json 的 activeModelId 条目
import { loadConfig } from '../store/config'
import type { Mission } from './types'

export interface ResolvedLLM {
  provider: string
  base_url: string
  api_key: string
  model: string
  temperature: number
  max_tokens?: number
}

export function resolveLLMFromConfig(): ResolvedLLM | null {
  const cfg = loadConfig() as {
    activeModelId?: string
    models?: Array<Record<string, unknown>>
  }
  const models = Array.isArray(cfg.models) ? cfg.models : []
  if (!models.length) return null
  const active =
    models.find((m) => String(m.id) === String(cfg.activeModelId || '')) || models[0]
  const provider = String(active.provider || '').trim()
  const model = String(active.model || '').trim()
  if (!provider || !model) return null
  return {
    provider,
    base_url: String(active.baseUrl || active.base_url || ''),
    api_key: String(active.apiKey || active.api_key || ''),
    model,
    temperature: 0.7,
  }
}

/** 是否本地模型（单实例串行推理：本地模型尽量不并发，避免 --parallel 1 互相排队） */
export function isLocalLLM(llm: ResolvedLLM | null | undefined): boolean {
  if (!llm) return false
  const p = String(llm.provider || '').toLowerCase()
  if (p === 'llama-cpp' || p === 'llamacpp' || p === 'ollama' || p === 'local') return true
  return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/i.test(String(llm.base_url || ''))
}

export function resolveMissionLLM(mission?: Mission | null): ResolvedLLM | null {
  const pin = mission?.llm
  if (pin && pin.model) {
    return {
      provider: pin.provider || 'openai',
      base_url: pin.base_url || '',
      api_key: pin.api_key || '',
      model: pin.model,
      temperature: pin.temperature ?? 0.7,
      max_tokens: pin.max_tokens,
    }
  }
  return resolveLLMFromConfig()
}

/** 任务是否具备可执行条件（模型配置 / 工作区 / gate 命令） */
export function preflightMission(mission: Mission): { ok: boolean; error?: string } {
  const llm = resolveMissionLLM(mission)
  if (!llm) return { ok: false, error: '未配置可用模型（设置面板添加模型或为任务指定 llm）' }
  if (!llm.api_key && !/^https?:\/\/(127\.0\.0\.1|localhost)/i.test(llm.base_url || '')) {
    return { ok: false, error: '当前模型缺少 API Key' }
  }
  return { ok: true }
}
