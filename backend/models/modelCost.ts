// 模型单价表（每百万 token USD）+ 成本计算（对齐 CC utils/modelCost.ts）
// 价格取公开价目表（2025-2026），供会话级成本估算；未收录模型按 0 成本计（tokens 照记）

interface ModelPrice {
  input: number
  output: number
  cacheRead?: number // 缓存命中读取价；缺省 input × 0.1
  cacheWrite?: number // 缓存写入价；缺省 = input
}

const MODEL_PRICES: Record<string, ModelPrice> = {
  // OpenAI
  'gpt-4o': { input: 2.5, output: 10 },
  'gpt-4o-mini': { input: 0.15, output: 0.6 },
  'gpt-4.1': { input: 2, output: 8 },
  'gpt-4.1-mini': { input: 0.4, output: 1.6 },
  'o3': { input: 2, output: 8 },
  'o3-mini': { input: 1.1, output: 4.4 },
  'o4-mini': { input: 1.1, output: 4.4 },
  // Anthropic
  'claude-opus-4': { input: 15, output: 75 },
  'claude-opus-4-1': { input: 15, output: 75 },
  'claude-sonnet-4': { input: 3, output: 15 },
  'claude-sonnet-4-5': { input: 3, output: 15 },
  'claude-haiku-3-5': { input: 0.8, output: 4 },
  'claude-haiku-4-5': { input: 1, output: 5 },
  // Google
  'gemini-2.5-flash': { input: 0.3, output: 2.5 },
  'gemini-2.5-pro': { input: 1.25, output: 10 },
  'gemini-2.0-flash': { input: 0.1, output: 0.4 },
  // DeepSeek / 国产
  'deepseek-chat': { input: 0.27, output: 1.1 },
  'deepseek-reasoner': { input: 0.55, output: 2.19 },
  'glm-4-plus': { input: 4, output: 4 },
  'glm-4-flash': { input: 0.1, output: 0.1 },
  'glm-4.5': { input: 1.6, output: 6.4 },
  'qwen-max': { input: 1.6, output: 6.4 },
  'qwen-plus': { input: 0.4, output: 1.2 },
  'kimi-k2': { input: 0.6, output: 2.5 },
  // xAI
  'grok-3': { input: 3, output: 15 },
  'grok-3-mini': { input: 0.3, output: 0.5 },
}

// 模型名 → 单价：精确匹配优先；否则按 key 长度降序做前缀匹配（兼容日期后缀如 claude-sonnet-4-20250514）
export function getModelPrice(model: string): ModelPrice | null {
  if (!model) return null
  if (MODEL_PRICES[model]) return MODEL_PRICES[model]
  const keys = Object.keys(MODEL_PRICES).sort((a, b) => b.length - a.length)
  for (const key of keys) {
    if (model.startsWith(key)) return MODEL_PRICES[key]
  }
  return null
}

// 计算一次调用的成本（USD）。未知模型返回 0（不因缺价而影响 tokens 记账）
export function computeCost(
  model: string,
  u: { promptTokens: number; completionTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number }
): number {
  const price = getModelPrice(model)
  if (!price) return 0
  const cacheRead = (u.cacheReadTokens || 0) / 1e6 * (price.cacheRead ?? price.input * 0.1)
  const cacheWrite = (u.cacheWriteTokens || 0) / 1e6 * (price.cacheWrite ?? price.input)
  const input = u.promptTokens / 1e6 * price.input
  const output = u.completionTokens / 1e6 * price.output
  return Math.round((input + output + cacheRead + cacheWrite) * 1e6) / 1e6
}

export type { ModelPrice }
