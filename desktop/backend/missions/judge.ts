// Judge（LLM 判定）与合同起草：严格 JSON 解析；judge 出错 fail-open 为 continue
import { getLLM } from '../models/llm'
import type { ResolvedLLM } from './llm'
import {
  buildDraftContractPrompt,
  buildJudgePrompt,
  buildMilestoneJudgePrompt,
  judgeSystemPrompt,
  milestoneJudgeSystemPrompt,
} from './prompts'
import type { AcceptanceContract, MilestoneDef, Mission, MissionVerdict, MissionVerdictName } from './types'

const VALID_VERDICTS: MissionVerdictName[] = ['done', 'continue', 'wait', 'needs_user', 'blocked']
const JUDGE_TIMEOUT_MS = 60_000
const DRAFT_TIMEOUT_MS = 60_000

export interface ChatLLMInput {
  provider: string
  base_url?: string
  api_key?: string
  model: string
  temperature?: number
  max_tokens?: number
}

/** 单次非流式补全（收集 token 到 complete）；超时中止 */
export async function completeOnce(
  llm: ChatLLMInput,
  system: string,
  user: string,
  opts: { timeoutMs?: number; signal?: AbortSignal } = {}
): Promise<string> {
  const controller = new AbortController()
  const timeout = opts.timeoutMs ?? 60_000
  const timer = setTimeout(() => controller.abort(), timeout)
  const onAbort = (): void => controller.abort()
  opts.signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const client = getLLM({
      provider: llm.provider,
      base_url: llm.base_url || '',
      api_key: llm.api_key || '',
      model: llm.model,
      temperature: llm.temperature ?? 0,
      max_tokens: llm.max_tokens ?? 400,
    })
    let out = ''
    for await (const ev of client.astream(
      [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      undefined,
      controller.signal
    )) {
      if (ev.type === 'token') out += ev.content
      else if (ev.type === 'complete') out = ev.content || out
    }
    return out
  } finally {
    clearTimeout(timer)
    opts.signal?.removeEventListener('abort', onAbort)
  }
}

/** 从模型输出中提取第一个 JSON 对象（容忍 markdown 代码块与前后说明文字） */
export function extractJsonObject(text: string): Record<string, unknown> | null {
  const t = String(text || '')
  const start = t.indexOf('{')
  if (start < 0) return null
  let depth = 0
  let inStr = false
  let esc = false
  for (let i = start; i < t.length; i++) {
    const ch = t[i]
    if (inStr) {
      if (esc) esc = false
      else if (ch === '\\') esc = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') inStr = true
    else if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) {
        try {
          const obj = JSON.parse(t.slice(start, i + 1))
          if (obj && typeof obj === 'object' && !Array.isArray(obj)) return obj as Record<string, unknown>
        } catch (_e) {
          return null
        }
        return null
      }
    }
  }
  return null
}

export function parseVerdict(raw: string): { verdict: MissionVerdictName; reason: string } | null {
  const obj = extractJsonObject(raw)
  if (!obj) return null
  let verdict = typeof obj.verdict === 'string' ? (obj.verdict as string).toLowerCase().trim() : ''
  // 兼容旧形状 {"done": true, "reason": "..."}
  if (!verdict && typeof obj.done === 'boolean') verdict = obj.done ? 'done' : 'continue'
  if (!VALID_VERDICTS.includes(verdict as MissionVerdictName)) return null
  const reason = typeof obj.reason === 'string' ? obj.reason.trim().slice(0, 500) : ''
  return { verdict: verdict as MissionVerdictName, reason: reason || '(无理由)' }
}

/** 判定任务是否达成；任何错误 fail-open 为 continue（预算兜底） */
export async function judgeMission(
  mission: Mission,
  lastReply: string,
  gateSummary: string,
  llm: ResolvedLLM,
  signal?: AbortSignal
): Promise<MissionVerdict> {
  const at = new Date().toISOString()
  try {
    const raw = await completeOnce(
      { ...llm, temperature: 0, max_tokens: 200 },
      judgeSystemPrompt(),
      buildJudgePrompt(mission, lastReply, gateSummary),
      { timeoutMs: JUDGE_TIMEOUT_MS, signal }
    )
    const parsed = parseVerdict(raw)
    if (!parsed) {
      return { verdict: 'continue', reason: `judge 输出无法解析，按 continue 处理：${raw.slice(0, 120)}`, at, failOpen: true }
    }
    return { verdict: parsed.verdict, reason: parsed.reason, at }
  } catch (e) {
    return { verdict: 'continue', reason: `judge 调用失败，按 continue 处理：${(e as Error).message}`, at, failOpen: true }
  }
}

export interface MilestoneVerdict {
  passed: boolean
  reason: string
  evidence?: string
  failOpen?: boolean
}

/** 判定「当前里程碑的验收标准」是否满足；出错 fail-open 为未通过（继续推进） */
export async function judgeMilestone(
  mission: Mission,
  milestone: MilestoneDef,
  lastReply: string,
  gateSummary: string,
  llm: ResolvedLLM,
  signal?: AbortSignal
): Promise<MilestoneVerdict> {
  try {
    const raw = await completeOnce(
      { ...llm, temperature: 0, max_tokens: 200 },
      milestoneJudgeSystemPrompt(),
      buildMilestoneJudgePrompt(mission, milestone, lastReply, gateSummary),
      { timeoutMs: JUDGE_TIMEOUT_MS, signal }
    )
    const obj = extractJsonObject(raw)
    if (!obj) {
      return { passed: false, reason: `里程碑判定输出无法解析，按未通过处理：${raw.slice(0, 120)}`, failOpen: true }
    }
    const passed = obj.passed === true || obj.done === true
    const reason = typeof obj.reason === 'string' && obj.reason.trim() ? obj.reason.trim().slice(0, 500) : '(无理由)'
    const evidence = typeof obj.evidence === 'string' ? obj.evidence.trim().slice(0, 800) : undefined
    return { passed, reason, ...(evidence ? { evidence } : {}) }
  } catch (e) {
    return { passed: false, reason: `里程碑判定失败，按未通过处理：${(e as Error).message}`, failOpen: true }
  }
}

export interface DraftContractResult {
  contract: AcceptanceContract
  drafted: boolean
  error?: string
}

/** 把一句话目标扩成验收合同；LLM 不可用/解析失败时退回确定性默认合同 */
export async function draftContract(
  objective: string,
  llm: ResolvedLLM | null,
  workspace?: string,
  signal?: AbortSignal
): Promise<DraftContractResult> {
  const obj = String(objective || '').trim()
  const fallback: AcceptanceContract = {
    outcome: obj,
    verification: '由验收人确认目标达成',
    gates: [],
    judge: true,
  }
  if (!llm) return { contract: fallback, drafted: false, error: 'no llm configured' }
  try {
    const raw = await completeOnce(
      { ...llm, temperature: 0.2, max_tokens: 600 },
      '你是任务规划助手，负责把目标扩写成可验收的合同。只输出 JSON。',
      buildDraftContractPrompt(obj, workspace),
      { timeoutMs: DRAFT_TIMEOUT_MS, signal }
    )
    const parsed = extractJsonObject(raw)
    if (!parsed) return { contract: fallback, drafted: false, error: 'draft output unparseable' }
    const gatesRaw = Array.isArray(parsed.gates) ? parsed.gates : []
    const gates: AcceptanceContract['gates'] = []
    gatesRaw.forEach((g, i) => {
      const cmd = typeof g === 'string' ? g : g && typeof g === 'object' ? String((g as Record<string, unknown>).command || '') : ''
      if (cmd.trim()) gates.push({ id: `g${i + 1}`, command: cmd.trim() })
    })
    const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
    const contract: AcceptanceContract = {
      outcome: str(parsed.outcome) || obj,
      verification: str(parsed.verification) || (gates.length ? '验收命令全部退出码为 0' : '由验收人确认目标达成'),
      constraints: str(parsed.constraints) || undefined,
      boundaries: str(parsed.boundaries) || undefined,
      stopWhen: str(parsed.stopWhen) || undefined,
      gates,
      judge: true,
    }
    return { contract, drafted: true }
  } catch (e) {
    return { contract: fallback, drafted: false, error: (e as Error).message }
  }
}
