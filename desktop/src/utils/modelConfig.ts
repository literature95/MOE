import { type ModelEntry } from '../store'

export interface ModelGroupInput {
  tempId: string
  provider: string
  label: string
  baseUrl: string
  apiKey: string
  /** 当前选中的模型 id */
  model: string
  /** 该密钥下全部可选模型 id（不传则保留原有列表） */
  models?: string[]
  capabilities?: string[]
  category?: string
}

/**
 * 同一提供商 + Base URL + API Key 只保留一条模型配置：
 * 已存在则更新 model / models 等字段（保持原 id，确保增量 PATCH 可持久化），
 * 不存在则新增一条。
 */
export function upsertModelGroup(
  entries: ModelEntry[],
  input: ModelGroupInput
): { models: ModelEntry[]; id: string } {
  const existing = entries.find(
    (m) => m.provider === input.provider && m.baseUrl === input.baseUrl && m.apiKey === input.apiKey
  )
  const id = existing?.id || input.tempId
  const entry: ModelEntry = {
    ...(existing || {}),
    id,
    provider: input.provider,
    label: input.label || existing?.label || input.provider,
    baseUrl: input.baseUrl,
    apiKey: input.apiKey,
    model: input.model,
    models: input.models ?? existing?.models,
    capabilities: input.capabilities || existing?.capabilities || [],
    category: input.category || existing?.category || '',
  }
  const models = existing
    ? entries.map((m) => (m.id === existing.id ? entry : m))
    : [...entries, entry]
  return { models, id }
}
