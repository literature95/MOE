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
  /** 治理层审核锁：开启后拦截自动改写（自训练/进化/回滚），只能提修订提案 */
  reviewLock?: boolean
}

export type ExpertWikiKind = 'concept' | 'entity' | 'comparison'
export type ExpertLayer = 'notes' | 'wiki'
export type Authorship = 'AI' | 'HYBRID' | 'HUMAN'
export type AiRole = 'NONE' | 'EDIT' | 'RESEARCH' | 'DRAFT' | 'FULL'
export type ReadStatus =
  | 'UNREAD'
  | 'READING'
  | 'READ'
  | 'EDITING'
  | 'ENHANCED'
  | 'ARCHIVED'
  | 'DROPPED'
  | 'STALE'

export interface Provenance {
  authorship: Authorship
  ai_role: AiRole
  read_status: ReadStatus
  ai_last_modified?: string
  human_reviewed_at?: string
  review_required: boolean
  sources: string[]
}

/** notes/ 或 wiki/ 下的知识文档（含 frontmatter 溯源元数据） */
export interface ExpertKnowledgeDoc {
  path: string
  layer: ExpertLayer
  slug: string
  title: string
  body: string
  kind: ExpertWikiKind
  provenance: Provenance
  updatedAt: string
}

export type ExpertWikiPage = ExpertKnowledgeDoc

export interface WikiWorkflowResult {
  ingested: number
  lessonsAdded: number
  notesWritten: string[]
  pagesWritten: string[]
  usedLLM: boolean
}

export interface CompileNotesResult {
  compiled: string[]
  skippedUnreviewed: string[]
}

export interface IngestRawResult {
  sourcePath: string
  rawPath: string
  chars: number
  notes: Array<{ path: string; slug: string; title: string }>
  usedLLM: boolean
}

export interface WikiHealthResult {
  ok: boolean
  repaired: boolean
  issues: Array<{ level: 'error' | 'warn'; code: string; detail: string }>
  stats: {
    sources: number
    raw: number
    notes: number
    pages: number
    concepts: number
    entities: number
    comparisons: number
    pendingReview: number
    nodes: number
    edges: number
  }
}

export interface ExpertKnowledgeSnapshot {
  layout: string[]
  core: string
  supplementSkills: string[]
  coreChars: number
  coreHash: string
  sources: Array<{ path: string; chars: number; sha256?: string; addedAt?: string }>
  manifest: string
  notes: ExpertKnowledgeDoc[]
  pages: ExpertKnowledgeDoc[]
  indexMd: string
  logMd: string
  graphJson: string
  schema: Record<string, unknown>
  profileRules: Record<string, unknown>
}

export interface ExpertProposal {
  id: string
  at: string
  kind: 'prompt'
  title: string
  source: 'train' | 'evolve' | 'refine' | 'rollback' | 'manual'
  baseVersion: number
  candidate: string
  reason: string
  status: 'pending' | 'accepted' | 'rejected'
  decidedAt?: string
  decisionNote?: string
}

export interface ExpertAuditEntry {
  id: string
  at: string
  actor: 'human' | 'auto' | 'system'
  action: string
  detail: string
  version?: number
}

export interface ExpertIntegrity {
  ok: boolean
  issues: string[]
  version: number
  promptHash: string
  schemaHash: string
}

export interface ExpertGovernance {
  reviewLock: boolean
  integrity: ExpertIntegrity
  proposals: ExpertProposal[]
  audit: ExpertAuditEntry[]
}

export interface ExpertIndexEntry {
  /** 条目键 = 文档 vault 相对路径（如 notes/xxx.md 或 wiki/concepts/xxx.md） */
  slug: string
  layer?: ExpertLayer
  title: string
  keys: string[]
  weight: number
  hits: number
  correct: number
  wrong: number
  createdAt: string
  updatedAt: string
  lastUsedAt?: string
}

export interface ExpertIndexSnapshot {
  version: number
  updatedAt: string
  entries: ExpertIndexEntry[]
}

export interface ExpertWikiHit {
  slug: string
  path: string
  layer: ExpertLayer
  reviewRequired: boolean
  title: string
  body: string
  score: number
  matchedKeys: string[]
}

export interface ExpertUsageEntry {
  id: string
  at: string
  source: 'chat' | 'mission' | 'agent' | 'manual'
  outcome: 'success' | 'fail' | 'corrected' | 'unknown'
  input: string
  output: string
  feedback?: string
  sessionId?: string
  missionId?: string
  retrieved?: string[]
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

/** 按需构建专家：仅需角色名即可现场内化；带 missionId 时自动加入该任务协作列表 */
export async function forgeExpert(
  opts: {
    name: string
    role?: string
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

export interface LearnFolderResult {
  folder: string
  folderName: string
  files: number
  added: number
  reused: number
  chars: number
  sources: string[]
  notes: number
  usedLLM: boolean
}
export interface LearnFolderPreview {
  folder: string
  folderName: string
  files: string[]
}

/** 给已有专家喂一个本地 skill 文件夹：教材原文落 sources/，可选生成学习笔记草稿 */
export async function learnExpertFolder(opts: {
  expertId: string
  folder: string
  llm?: ExpertLLMRequest
  useLLM?: boolean
  preview?: boolean
}): Promise<{ result?: LearnFolderResult; preview?: LearnFolderPreview }> {
  const data = await request<{
    ok?: boolean
    result?: LearnFolderResult
    preview?: LearnFolderPreview
    error?: string
  }>('POST', '/api/experts/learn-folder', {
    body: {
      expert_id: opts.expertId,
      folder: opts.folder,
      llm: opts.llm,
      use_llm: opts.useLLM,
      preview: opts.preview,
    },
  })
  if (!data.ok) throw new Error(data.error || '内化学习失败')
  return { result: data.result, preview: data.preview }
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

/** 数据层：编辑专家数据（名称/描述/手册/工具白名单/模型/触发场景） */
export async function updateExpertApi(
  id: string,
  patch: {
    name?: string
    description?: string
    prompt?: string
    allowedTools?: string[]
    model?: string | null
    triggers?: string[]
    baseVersion?: number
  }
): Promise<ExpertInfo> {
  const data = await request<{ ok?: boolean; expert?: ExpertInfo; error?: string }>(
    'POST',
    '/api/experts/update',
    {
      body: {
        expert_id: id,
        name: patch.name,
        description: patch.description,
        prompt: patch.prompt,
        allowed_tools: patch.allowedTools,
        model: patch.model,
        triggers: patch.triggers,
        base_version: patch.baseVersion,
      },
    }
  )
  if (!data.ok || !data.expert) throw new Error(data.error || '保存专家数据失败')
  return data.expert
}

/** 训练层：读取专家的使用记录（每次使用的输入/输出/结果/反馈） */
export async function fetchExpertUsage(id: string, limit = 50): Promise<ExpertUsageEntry[]> {
  const data = await request<{ ok?: boolean; usage?: ExpertUsageEntry[] }>('GET', '/api/experts/usage', {
    query: { expert_id: id, limit: String(limit) },
  })
  return data.usage || []
}

/** 训练层：手动记录一次使用 */
export async function recordExpertUsageApi(
  id: string,
  entry: {
    source?: ExpertUsageEntry['source']
    outcome: ExpertUsageEntry['outcome']
    input: string
    output: string
    feedback?: string
    retrieved?: string[]
  }
): Promise<ExpertUsageEntry> {
  const data = await request<{ ok?: boolean; entry?: ExpertUsageEntry; error?: string }>(
    'POST',
    '/api/experts/usage',
    { body: { expert_id: id, ...entry } }
  )
  if (!data.ok || !data.entry) throw new Error(data.error || '记录使用失败')
  return data.entry
}

/** 训练层：根据使用记录自训练（候选手册 + 评测门禁） */
export async function trainExpertFromUsageApi(
  id: string,
  opts?: { llm?: ExpertLLMRequest; useLLM?: boolean; maxEntries?: number; note?: string }
): Promise<{
  applied: boolean
  reason: string
  expert: ExpertInfo
  usedEntries: number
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
    usedEntries?: number
    currentPassed?: number
    candidatePassed?: number
    total?: number
  }>('POST', '/api/experts/train', {
    body: {
      expert_id: id,
      llm: opts?.llm,
      use_llm: opts?.useLLM,
      max_entries: opts?.maxEntries,
      note: opts?.note,
    },
  })
  if (!data.ok || !data.expert) throw new Error(data.error || '训练失败')
  return {
    applied: !!data.applied,
    reason: data.reason || '',
    expert: data.expert,
    usedEntries: data.usedEntries || 0,
    currentPassed: data.currentPassed,
    candidatePassed: data.candidatePassed,
    total: data.total,
  }
}

/** 知识表示层：sources/notes/wiki/schema 快照 */
export async function fetchExpertKnowledge(id: string): Promise<ExpertKnowledgeSnapshot> {
  const data = await request<{ ok?: boolean; snapshot?: ExpertKnowledgeSnapshot; error?: string }>(
    'GET',
    '/api/experts/knowledge',
    { query: { expert_id: id } }
  )
  if (!data.ok || !data.snapshot) throw new Error(data.error || '读取专家知识失败')
  return data.snapshot
}

/** 知识表示层：读取一份原始材料正文（sources/ 只读查看） */
export async function fetchExpertSource(id: string, path: string): Promise<string> {
  const data = await request<{ ok?: boolean; text?: string; error?: string }>(
    'GET',
    '/api/experts/source',
    { query: { expert_id: id, path } }
  )
  if (!data.ok) throw new Error(data.error || '读取材料失败')
  return data.text || ''
}

/** 知识底座：人工写入 notes/ 或 wiki/ 文档（走写时门控） */
export async function saveExpertDoc(
  id: string,
  doc: {
    path?: string
    slug?: string
    layer: ExpertLayer
    kind?: ExpertWikiKind
    title: string
    body: string
  }
): Promise<ExpertKnowledgeDoc> {
  const data = await request<{
    ok?: boolean
    doc?: ExpertKnowledgeDoc
    page?: ExpertKnowledgeDoc
    error?: string
  }>('POST', '/api/experts/wiki', { body: { expert_id: id, ...doc } })
  const saved = data.doc || data.page
  if (!data.ok || !saved) throw new Error(data.error || '保存知识文档失败')
  return saved
}

/** 人工设置补充技能清单（写 schema/skills.json），可选把技能原文导入 sources/ + notes/ 待审 */
export async function saveExpertSupplementSkills(
  id: string,
  skills: string[],
  importSources = false
): Promise<{ skills: string[]; sourcePaths: string[]; notePaths: string[] }> {
  const data = await request<{
    ok?: boolean
    skills?: string[]
    sourcePaths?: string[]
    notePaths?: string[]
    error?: string
  }>('POST', '/api/experts/skills', { body: { expert_id: id, skills, import_sources: importSources } })
  if (!data.ok) throw new Error(data.error || '保存技能补充失败')
  return { skills: data.skills || [], sourcePaths: data.sourcePaths || [], notePaths: data.notePaths || [] }
}

export async function deleteExpertDoc(id: string, path: string): Promise<boolean> {
  const data = await request<{ ok?: boolean; deleted?: boolean; error?: string }>(
    'POST',
    '/api/experts/wiki/delete',
    { body: { expert_id: id, path } }
  )
  if (!data.ok) throw new Error(data.error || '删除失败')
  return !!data.deleted
}

/** 人工确认评审（review confirm）：唯一清除 review_required 的评审动作 */
export async function reviewExpertDoc(
  id: string,
  path: string,
  readStatus?: ReadStatus
): Promise<ExpertKnowledgeDoc> {
  const data = await request<{ ok?: boolean; doc?: ExpertKnowledgeDoc; error?: string }>(
    'POST',
    '/api/experts/review',
    { body: { expert_id: id, path, read_status: readStatus } }
  )
  if (!data.ok || !data.doc) throw new Error(data.error || '确认评审失败')
  return data.doc
}

/** 编译已人工确认的 notes → wiki/（未确认笔记会被跳过） */
export async function compileExpertNotesApi(
  id: string,
  paths?: string[]
): Promise<CompileNotesResult> {
  const data = await request<{
    ok?: boolean
    result?: CompileNotesResult
    error?: string
  }>('POST', '/api/experts/wiki/compile', { body: { expert_id: id, paths } })
  if (!data.ok || !data.result) throw new Error(data.error || '编译失败')
  return data.result
}

/** 治理层：审核锁 / 版本校验 / 修订提案 / 审计日志 */
export async function fetchExpertGovernance(id: string): Promise<ExpertGovernance> {
  const data = await request<{ ok?: boolean; error?: string } & Partial<ExpertGovernance>>(
    'GET',
    '/api/experts/governance',
    { query: { expert_id: id } }
  )
  if (!data.ok) throw new Error(data.error || '读取治理状态失败')
  return {
    reviewLock: !!data.reviewLock,
    integrity: data.integrity || { ok: false, issues: [], version: 0, promptHash: '', schemaHash: '' },
    proposals: data.proposals || [],
    audit: data.audit || [],
  }
}

export async function setExpertLock(id: string, locked: boolean): Promise<boolean> {
  const data = await request<{ ok?: boolean; reviewLock?: boolean; error?: string }>(
    'POST',
    '/api/experts/lock',
    { body: { expert_id: id, locked } }
  )
  if (!data.ok) throw new Error(data.error || '设置审核锁失败')
  return !!data.reviewLock
}

export async function createExpertProposalApi(
  id: string,
  input: { title?: string; candidate: string; reason?: string }
): Promise<ExpertProposal> {
  const data = await request<{ ok?: boolean; proposal?: ExpertProposal; error?: string }>(
    'POST',
    '/api/experts/proposals',
    { body: { expert_id: id, source: 'manual', ...input } }
  )
  if (!data.ok || !data.proposal) throw new Error(data.error || '提交修订提案失败')
  return data.proposal
}

export async function decideExpertProposalApi(
  id: string,
  proposalId: string,
  accept: boolean,
  note?: string
): Promise<{ proposal: ExpertProposal; expert?: ExpertInfo }> {
  const data = await request<{
    ok?: boolean
    proposal?: ExpertProposal
    expert?: ExpertInfo
    error?: string
  }>('POST', '/api/experts/proposals', {
    body: { expert_id: id, proposal_id: proposalId, action: accept ? 'accept' : 'reject', note },
  })
  if (!data.ok || !data.proposal) throw new Error(data.error || '处理提案失败')
  return { proposal: data.proposal, expert: data.expert }
}

export async function verifyExpertIntegrityApi(
  id: string,
  repair = false
): Promise<ExpertIntegrity> {
  const data = await request<{ ok?: boolean; integrity?: ExpertIntegrity; error?: string }>(
    'POST',
    '/api/experts/integrity',
    { body: { expert_id: id, action: repair ? 'repair' : 'verify' } }
  )
  if (!data.ok || !data.integrity) throw new Error(data.error || '版本校验失败')
  return data.integrity
}

/** 索引演化层：KeyStore 快照 */
export async function fetchExpertIndex(id: string): Promise<ExpertIndexSnapshot> {
  const data = await request<{ ok?: boolean; error?: string } & Partial<ExpertIndexSnapshot>>(
    'GET',
    '/api/experts/index',
    { query: { expert_id: id } }
  )
  if (!data.ok) throw new Error(data.error || '读取索引失败')
  return { version: data.version || 0, updatedAt: data.updatedAt || '', entries: data.entries || [] }
}

export async function evolveExpertIndexApi(id: string): Promise<{
  result: { entries: number; added: number; removed: number; decayed: number; keysAdded: number; keysDropped: number }
  snapshot: ExpertIndexSnapshot
}> {
  const data = await request<{
    ok?: boolean
    error?: string
    result?: { entries: number; added: number; removed: number; decayed: number; keysAdded: number; keysDropped: number }
    version?: number
    updatedAt?: string
    entries?: ExpertIndexEntry[]
  }>('POST', '/api/experts/index/evolve', { body: { expert_id: id } })
  if (!data.ok || !data.result) throw new Error(data.error || '演化索引失败')
  return {
    result: data.result,
    snapshot: { version: data.version || 0, updatedAt: data.updatedAt || '', entries: data.entries || [] },
  }
}

export async function searchExpertIndexApi(
  id: string,
  query: string
): Promise<{ hits: ExpertWikiHit[]; chars: number }> {
  const data = await request<{ ok?: boolean; hits?: ExpertWikiHit[]; chars?: number; error?: string }>(
    'POST',
    '/api/experts/index/search',
    { body: { expert_id: id, query } }
  )
  if (!data.ok) throw new Error(data.error || '检索失败')
  return { hits: data.hits || [], chars: data.chars || 0 }
}

/** 录入原始材料：写不可变 sources/ 并生成 notes/ 待审笔记草稿 */
export async function ingestExpertRawApi(
  id: string,
  input: { name?: string; content: string; llm?: ExpertLLMRequest; useLLM?: boolean }
): Promise<IngestRawResult> {
  const data = await request<{ ok?: boolean; result?: IngestRawResult; error?: string }>(
    'POST',
    '/api/experts/wiki/ingest',
    {
      body: {
        expert_id: id,
        name: input.name,
        content: input.content,
        llm: input.llm,
        use_llm: input.useLLM !== false,
      },
    }
  )
  if (!data.ok || !data.result) throw new Error(data.error || '录入失败')
  return data.result
}

/** 工具层 update：补齐未摘要的 raw 材料并沉淀使用教训到 wiki */
export async function updateExpertWikiApi(
  id: string,
  opts?: { note?: string; llm?: ExpertLLMRequest; useLLM?: boolean }
): Promise<WikiWorkflowResult> {
  const data = await request<{ ok?: boolean; result?: WikiWorkflowResult; error?: string }>(
    'POST',
    '/api/experts/wiki/update',
    {
      body: {
        expert_id: id,
        note: opts?.note,
        llm: opts?.llm,
        use_llm: opts?.useLLM !== false,
      },
    }
  )
  if (!data.ok || !data.result) throw new Error(data.error || '更新失败')
  return data.result
}

/** 工具层 healthcheck：体检 wiki 结构、双链、_meta 与 KeyStore，可选自动修复 */
export async function healthcheckExpertWikiApi(
  id: string,
  repair = false
): Promise<WikiHealthResult> {
  const data = await request<{ ok?: boolean; result?: WikiHealthResult; error?: string }>(
    'POST',
    '/api/experts/wiki/healthcheck',
    { body: { expert_id: id, repair } }
  )
  if (!data.ok || !data.result) throw new Error(data.error || '体检失败')
  return data.result
}
