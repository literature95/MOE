// 提供商查询层：类型契约 + 查询函数。
// 数据在 providers.generated.ts —— 由 scripts/generate-providers.mjs 从 providers.seed.json 生成，禁止手改。
// 改提供商：编辑 backend/models/providers.seed.json 后运行 npm run generate:providers（联网刷新：npm run refresh:providers）

import { PROVIDERS } from './providers.generated'

type ApiFormat = 'openai_chat' | 'anthropic'

interface ProviderInfo {
  name: string
  category: string
  base_url: string
  default_model: string
  api_format: ApiFormat
  capabilities: string[]
  icon: string
  icon_color: string
  context_window?: number
}

function getProviderInfo(providerId: string): ProviderInfo | null {
  return PROVIDERS[providerId] || null
}

function listProviders(): Record<string, ProviderInfo> {
  const out: Record<string, ProviderInfo> = {}
  for (const [pid, info] of Object.entries(PROVIDERS)) {
    out[pid] = { ...info }
  }
  return out
}

export { PROVIDERS, getProviderInfo, listProviders }
export type { ProviderInfo, ApiFormat }
