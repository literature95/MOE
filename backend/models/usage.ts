// 用量统计：照搬 backend/models/usage.py
// 内存中的累计计数器（进程重启归零，和 Python 版行为一致）

interface UsageData {
  total_requests: number
  total_tokens: number
  total_prompt_tokens: number
  total_completion_tokens: number
  by_model: Record<string, number>
  by_provider: Record<string, number>
}

const _usage: UsageData = {
  total_requests: 0,
  total_tokens: 0,
  total_prompt_tokens: 0,
  total_completion_tokens: 0,
  by_model: {},
  by_provider: {},
}

function recordUsage(
  model: string,
  provider: string,
  tokens: number,
  promptTokens = 0,
  completionTokens = 0
): void {
  _usage.total_requests += 1
  _usage.total_tokens += tokens
  _usage.total_prompt_tokens += promptTokens
  _usage.total_completion_tokens += completionTokens
  _usage.by_model[model] = (_usage.by_model[model] || 0) + tokens
  _usage.by_provider[provider] = (_usage.by_provider[provider] || 0) + 1
}

function getUsage(): UsageData {
  // 返回浅拷贝，避免外部修改内部状态
  return {
    total_requests: _usage.total_requests,
    total_tokens: _usage.total_tokens,
    total_prompt_tokens: _usage.total_prompt_tokens,
    total_completion_tokens: _usage.total_completion_tokens,
    by_model: { ..._usage.by_model },
    by_provider: { ..._usage.by_provider },
  }
}

function resetUsage(): void {
  _usage.total_requests = 0
  _usage.total_tokens = 0
  _usage.total_prompt_tokens = 0
  _usage.total_completion_tokens = 0
  _usage.by_model = {}
  _usage.by_provider = {}
}

export { recordUsage, getUsage, resetUsage }
