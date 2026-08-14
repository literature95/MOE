// 用量统计：全局进程级计数器（照搬 backend/models/usage.py）+ 会话级追踪（T1.2）
// 会话级：内存 Map（进程重启归零）+ 持久化到会话文件（SessionFile.usage），恢复时校验会话 id 防串号
import { computeCost } from './modelCost'

interface UsageData {
  total_requests: number
  total_tokens: number
  total_prompt_tokens: number
  total_completion_tokens: number
  by_model: Record<string, number>
  by_provider: Record<string, number>
}

// T1.2 会话级用量：按模型拆分 input/output/cache，成本按单价表实时计算
export interface SessionUsage {
  sessionId: string // 防串号：文件恢复时与当前会话 id 不一致则丢弃
  model: string
  requests: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  costUsd: number
  updatedAt: string
}

export interface SessionUsageInput {
  promptTokens: number
  completionTokens: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
}

const _usage: UsageData = {
  total_requests: 0,
  total_tokens: 0,
  total_prompt_tokens: 0,
  total_completion_tokens: 0,
  by_model: {},
  by_provider: {},
}

const _bySession = new Map<string, SessionUsage>()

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

// 会话级记账（内存）：存在则累加，不存在则新建；返回累加后的快照
function recordSessionUsage(sessionId: string, model: string, u: SessionUsageInput): SessionUsage {
  const cost = computeCost(model, u)
  const now = new Date().toISOString()
  const existing = _bySession.get(sessionId)
  const merged: SessionUsage = existing
    ? {
        ...existing,
        model: existing.model || model,
        requests: existing.requests + 1,
        inputTokens: existing.inputTokens + u.promptTokens,
        outputTokens: existing.outputTokens + u.completionTokens,
        cacheReadTokens: existing.cacheReadTokens + (u.cacheReadTokens || 0),
        cacheWriteTokens: existing.cacheWriteTokens + (u.cacheWriteTokens || 0),
        costUsd: Math.round((existing.costUsd + cost) * 1e6) / 1e6,
        updatedAt: now,
      }
    : {
        sessionId,
        model,
        requests: 1,
        inputTokens: u.promptTokens,
        outputTokens: u.completionTokens,
        cacheReadTokens: u.cacheReadTokens || 0,
        cacheWriteTokens: u.cacheWriteTokens || 0,
        costUsd: cost,
        updatedAt: now,
      }
  _bySession.set(sessionId, merged)
  return merged
}

// 内存快照（无则 undefined）
function getSessionUsage(sessionId: string): SessionUsage | undefined {
  return _bySession.get(sessionId)
}

// 从会话文件恢复：sessionId 不匹配（改名/复用文件名）则清零不串号
// onLoad 由调用方注入（避免 usage.ts 依赖 store 层），返回恢复成功与否
function loadSessionUsage(sessionId: string, diskUsage: unknown): SessionUsage | undefined {
  const d = diskUsage as SessionUsage | null
  if (!d || d.sessionId !== sessionId) return undefined
  const restored: SessionUsage = {
    sessionId: d.sessionId,
    model: d.model || '',
    requests: d.requests || 0,
    inputTokens: d.inputTokens || 0,
    outputTokens: d.outputTokens || 0,
    cacheReadTokens: d.cacheReadTokens || 0,
    cacheWriteTokens: d.cacheWriteTokens || 0,
    costUsd: d.costUsd || 0,
    updatedAt: d.updatedAt || new Date().toISOString(),
  }
  _bySession.set(sessionId, restored)
  return restored
}

function resetSessionUsage(sessionId?: string): void {
  if (sessionId) _bySession.delete(sessionId)
  else _bySession.clear()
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

export {
  recordUsage,
  getUsage,
  resetUsage,
  recordSessionUsage,
  getSessionUsage,
  loadSessionUsage,
  resetSessionUsage,
}
export type { UsageData }
