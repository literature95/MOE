// 专家相关 API 与类型（从 api.ts 拆出，避免单文件触及代码行数棘轮）
import { request } from './api'
import type { Mission } from './api'

export interface ExpertEvalCase {
  id?: string
  input: string
  mustInclude?: string[]
  mustNotInclude?: string[]
}

export interface ExpertEvolutionLog {
  at: string
  applied: boolean
  reason: string
  sessionId?: string
  currentPassed?: number
  candidatePassed?: number
  total?: number
}

export interface ExpertInfo {
  id: string
  name: string
  description: string
  prompt: string
  version: number
  sourceSkill: string
  referenceIndex?: string[]
  allowedTools?: string[]
  triggers?: string[]
  model?: string
  createdAt: string
  updatedAt: string
  promptNote?: string
  history?: Array<{ version: number; at: string; note: string }>
  cases?: ExpertEvalCase[]
  evolutionLog?: ExpertEvolutionLog[]
}

export interface ExpertLLMRequest {
  provider: string
  base_url?: string
  api_key?: string
  model: string
}

export async function fetchExperts(): Promise<ExpertInfo[]> {
  const data = await request<{ experts?: ExpertInfo[] }>('GET', '/api/experts')
  return data.experts || []
}

export async function compileExpert(
  skillName: string,
  opts?: { llm?: ExpertLLMRequest; useLLM?: boolean; maxChars?: number }
): Promise<ExpertInfo> {
  const data = await request<{ ok?: boolean; expert?: ExpertInfo; error?: string }>(
    'POST',
    '/api/experts/compile',
    {
      body: {
        skill_name: skillName,
        llm: opts?.llm,
        use_llm: opts?.useLLM,
        max_chars: opts?.maxChars,
      },
    }
  )
  if (!data.ok || !data.expert) throw new Error(data.error || '内化失败')
  return data.expert
}

/** 按需构建专家：凭角色名 + 职责现场内化；带 missionId 时自动加入该任务协作列表 */
export async function forgeExpert(
  opts: {
    name: string
    role: string
    constraints?: string
    llm?: ExpertLLMRequest
    useLLM?: boolean
    maxChars?: number
    missionId?: string
  }
): Promise<{ expert: ExpertInfo; mission?: Mission | null }> {
  const data = await request<{
    ok?: boolean
    expert?: ExpertInfo
    mission?: Mission | null
    error?: string
  }>('POST', '/api/experts/forge', {
    body: {
      name: opts.name,
      role: opts.role,
      constraints: opts.constraints,
      llm: opts.llm,
      use_llm: opts.useLLM,
      max_chars: opts.maxChars,
      mission_id: opts.missionId,
    },
  })
  if (!data.ok || !data.expert) throw new Error(data.error || '构建专家失败')
  return { expert: data.expert, mission: data.mission }
}

export async function refineExpert(
  expertId: string,
  opts: { llm: ExpertLLMRequest; sessionId?: string; notes?: string; maxChars?: number }
): Promise<ExpertInfo> {
  const data = await request<{ ok?: boolean; expert?: ExpertInfo; error?: string }>(
    'POST',
    '/api/experts/refine',
    {
      body: {
        expert_id: expertId,
        llm: opts.llm,
        session_id: opts.sessionId,
        notes: opts.notes,
        max_chars: opts.maxChars,
      },
    }
  )
  if (!data.ok || !data.expert) throw new Error(data.error || '进化失败')
  return data.expert
}

export async function rollbackExpert(expertId: string, version: number): Promise<ExpertInfo> {
  const data = await request<{ ok?: boolean; expert?: ExpertInfo; error?: string }>(
    'POST',
    '/api/experts/rollback',
    { body: { expert_id: expertId, version } }
  )
  if (!data.ok || !data.expert) throw new Error(data.error || '回滚失败')
  return data.expert
}

/** 带评测门禁的进化：候选手册需在专家自带评测用例上严格优于当前版才会被采纳 */
export async function evolveExpert(
  expertId: string,
  opts: { llm: ExpertLLMRequest; sessionId?: string; notes?: string; maxChars?: number }
): Promise<{
  applied: boolean
  reason: string
  expert: ExpertInfo
  currentPassed?: number
  candidatePassed?: number
  total?: number
}> {
  const data = await request<{
    ok?: boolean
    error?: string
    applied?: boolean
    reason?: string
    expert?: ExpertInfo
    currentPassed?: number
    candidatePassed?: number
    total?: number
  }>('POST', '/api/experts/evolve', {
    body: {
      expert_id: expertId,
      llm: opts.llm,
      session_id: opts.sessionId,
      notes: opts.notes,
      max_chars: opts.maxChars,
    },
  })
  if (!data.ok || !data.expert) throw new Error(data.error || '进化失败')
  return {
    applied: !!data.applied,
    reason: data.reason || '',
    expert: data.expert,
    currentPassed: data.currentPassed,
    candidatePassed: data.candidatePassed,
    total: data.total,
  }
}

export async function saveExpertCases(
  expertId: string,
  cases: ExpertEvalCase[]
): Promise<ExpertInfo> {
  const data = await request<{ ok?: boolean; expert?: ExpertInfo; error?: string }>(
    'POST',
    '/api/experts/cases',
    { body: { expert_id: expertId, cases } }
  )
  if (!data.ok || !data.expert) throw new Error(data.error || '保存评测用例失败')
  return data.expert
}

export async function deleteExpertApi(id: string): Promise<boolean> {
  const data = await request<{ ok?: boolean }>('DELETE', '/api/experts', { query: { id } })
  return !!data.ok
}
