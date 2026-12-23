// 专家内核 HTTP 路由：知识底座（llm-wiki 四层） / 门控治理（写时门控、审核锁、提案、评审） / 索引演化（ERM）
// 所有业务写入统一走 write-gate.ts（写时门控），不直接调用 wiki.ts 的物理写函数。
import {
  createExpertProposal,
  decideExpertProposal,
  isExpertLocked,
  listExpertAudit,
  listExpertProposals,
  repairExpertIntegrity,
  setExpertReviewLock,
  verifyExpertIntegrity,
  type ExpertProposalSource,
} from './governance'
import { evolveExpertIndex, indexSnapshot, searchExpertWiki } from './index-evolution'
import { importSupplementSkillSources, validateAndWriteSupplementSkills } from './skill-supplement'
import type { ReadStatus } from './provenance'
import {
  confirmExpertDocumentReview,
  deleteKnowledgeDocGated,
  saveKnowledgeDocGated,
} from './write-gate'
import {
  knowledgeSnapshot,
  listKnowledgeDocs,
  listWikiDocs,
  readExpertProfile,
  readSource,
  type ExpertWikiKind,
} from './wiki'
import {
  compileExpertNotesToWiki,
  healthcheckExpertWiki,
  ingestExpertRaw,
  updateExpertWiki,
} from './wiki-workflows'
import type { ExpertLLMConfig } from './manager'

export interface ExpertLayerRouteRequest {
  method: string
  path: string
  query: Record<string, string>
  body: unknown
}

export interface ExpertLayerRouteResult {
  status: number
  data: unknown
}

const ok = (data: Record<string, unknown>): ExpertLayerRouteResult => ({
  status: 200,
  data: { ok: true, ...data },
})

const fail = (error: string): ExpertLayerRouteResult => ({
  status: 200,
  data: { ok: false, error },
})

const errMsg = (e: unknown): string => String((e as Error)?.message || e)

const READ_STATUSES: ReadStatus[] = [
  'UNREAD',
  'READING',
  'READ',
  'EDITING',
  'ENHANCED',
  'ARCHIVED',
  'DROPPED',
  'STALE',
]

function docPayload(expertId: string) {
  return { docs: listKnowledgeDocs(expertId), pages: listWikiDocs(expertId) }
}

export async function handleExpertLayerRoutes(
  req: ExpertLayerRouteRequest
): Promise<ExpertLayerRouteResult | null> {
  const { method, path: p, query: q, body } = req
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>
  const expertId = String(q?.expert_id || b.expert_id || '').trim()
  const needId = (): ExpertLayerRouteResult | null => (expertId ? null : fail('expert_id required'))

  // ===== 知识底座：sources / notes / wiki / schema =====
  if (p === '/api/experts/knowledge' && method === 'GET') {
    const miss = needId()
    if (miss) return miss
    const snapshot = knowledgeSnapshot(expertId)
    return snapshot ? ok({ snapshot }) : fail(`expert not found: ${expertId}`)
  }
  if (p === '/api/experts/source' && method === 'GET') {
    const miss = needId()
    if (miss) return miss
    if (!readExpertProfile(expertId)) return fail(`expert not found: ${expertId}`)
    const rel = String(q.path || '').trim()
    if (!rel) return fail('path required')
    const text = readSource(expertId, rel)
    if (!text) return fail(`source not found: ${rel}`)
    return ok({ path: rel, text: text.slice(0, 60000) })
  }
  if (p === '/api/experts/wiki' && method === 'POST') {
    const miss = needId()
    if (miss) return miss
    if (!readExpertProfile(expertId)) return fail(`expert not found: ${expertId}`)
    try {
      const title = String(b.title || '').trim()
      if (!title) return fail('title required')
      const kind = (['concept', 'entity', 'comparison'].includes(String(b.kind))
        ? String(b.kind)
        : 'concept') as ExpertWikiKind
      const layer: 'notes' | 'wiki' =
        b.layer === 'notes'
          ? 'notes'
          : b.layer === 'wiki'
            ? 'wiki'
            : String(b.path || '').startsWith('notes/')
              ? 'notes'
              : 'wiki'
      const doc = saveKnowledgeDocGated(expertId, {
        path: b.path ? String(b.path) : undefined,
        slug: b.slug ? String(b.slug) : undefined,
        layer,
        kind,
        title,
        body: String(b.body || ''),
        actor: 'human',
      })
      return ok({ doc, page: doc, ...docPayload(expertId) })
    } catch (e) {
      return fail(errMsg(e))
    }
  }
  if (p === '/api/experts/wiki/delete' && method === 'POST') {
    const miss = needId()
    if (miss) return miss
    if (!readExpertProfile(expertId)) return fail(`expert not found: ${expertId}`)
    try {
      const target = String(b.path || b.slug || '').trim()
      if (!target) return fail('path required')
      const deleted = deleteKnowledgeDocGated(expertId, target, { actor: 'human' })
      return ok({ deleted, ...docPayload(expertId) })
    } catch (e) {
      return fail(errMsg(e))
    }
  }
  if (p === '/api/experts/review' && method === 'POST') {
    const miss = needId()
    if (miss) return miss
    if (!readExpertProfile(expertId)) return fail(`expert not found: ${expertId}`)
    try {
      const rel = String(b.path || '').trim()
      if (!rel) return fail('path required')
      const readStatus = READ_STATUSES.includes(b.read_status as ReadStatus)
        ? (b.read_status as ReadStatus)
        : undefined
      const doc = confirmExpertDocumentReview(expertId, rel, readStatus)
      return ok({ doc, ...docPayload(expertId) })
    } catch (e) {
      return fail(errMsg(e))
    }
  }
  if (p === '/api/experts/skills' && method === 'POST') {
    const miss = needId()
    if (miss) return miss
    try {
      const names = Array.isArray(b.skills) ? b.skills.map(String) : []
      const skills = validateAndWriteSupplementSkills(expertId, names)
      const imported = b.import_sources === true ? await importSupplementSkillSources(expertId, skills) : { sourcePaths: [], notePaths: [] }
      const snapshot = knowledgeSnapshot(expertId)
      return ok({ skills, ...imported, snapshot, ...docPayload(expertId) })
    } catch (e) {
      return fail(errMsg(e))
    }
  }
  if (p === '/api/experts/wiki/compile' && method === 'POST') {
    const miss = needId()
    if (miss) return miss
    if (!readExpertProfile(expertId)) return fail(`expert not found: ${expertId}`)
    try {
      const result = compileExpertNotesToWiki(expertId, {
        paths: Array.isArray(b.paths) ? b.paths.map(String) : undefined,
      })
      return ok({ result, ...docPayload(expertId) })
    } catch (e) {
      return fail(errMsg(e))
    }
  }
  if (p === '/api/experts/wiki/ingest' && method === 'POST') {
    const miss = needId()
    if (miss) return miss
    if (!readExpertProfile(expertId)) return fail(`expert not found: ${expertId}`)
    try {
      const result = await ingestExpertRaw(expertId, {
        name: b.name ? String(b.name) : undefined,
        content: String(b.content || ''),
        llm: (b.llm || undefined) as ExpertLLMConfig | undefined,
        useLLM: b.use_llm !== false,
      })
      return ok({ result, ...docPayload(expertId) })
    } catch (e) {
      return fail(errMsg(e))
    }
  }
  if (p === '/api/experts/wiki/update' && method === 'POST') {
    const miss = needId()
    if (miss) return miss
    if (!readExpertProfile(expertId)) return fail(`expert not found: ${expertId}`)
    try {
      const result = await updateExpertWiki(expertId, {
        llm: (b.llm || undefined) as ExpertLLMConfig | undefined,
        useLLM: b.use_llm !== false,
        note: b.note ? String(b.note) : undefined,
      })
      return ok({ result, ...docPayload(expertId) })
    } catch (e) {
      return fail(errMsg(e))
    }
  }
  if (p === '/api/experts/wiki/healthcheck' && method === 'POST') {
    const miss = needId()
    if (miss) return miss
    if (!readExpertProfile(expertId)) return fail(`expert not found: ${expertId}`)
    try {
      const result = healthcheckExpertWiki(expertId, { repair: b.repair === true })
      return ok({ result })
    } catch (e) {
      return fail(errMsg(e))
    }
  }

  // ===== 门控治理：审核锁 / 版本校验 / 修订提案 / 审计 =====
  if (p === '/api/experts/governance' && method === 'GET') {
    const miss = needId()
    if (miss) return miss
    if (!readExpertProfile(expertId)) return fail(`expert not found: ${expertId}`)
    return ok({
      reviewLock: isExpertLocked(expertId),
      integrity: verifyExpertIntegrity(expertId),
      proposals: listExpertProposals(expertId),
      audit: listExpertAudit(expertId, 50),
    })
  }
  if (p === '/api/experts/lock' && method === 'POST') {
    const miss = needId()
    if (miss) return miss
    try {
      const locked = setExpertReviewLock(expertId, !!b.locked)
      return ok({ reviewLock: locked })
    } catch (e) {
      return fail(errMsg(e))
    }
  }
  if (p === '/api/experts/proposals' && method === 'POST') {
    const miss = needId()
    if (miss) return miss
    try {
      if (b.proposal_id) {
        const r = decideExpertProposal(
          expertId,
          String(b.proposal_id),
          b.action === 'accept',
          b.note ? String(b.note) : undefined
        )
        return r.ok
          ? ok({ proposal: r.proposal, expert: r.expert })
          : fail(r.error || '处理提案失败')
      }
      const sources: ExpertProposalSource[] = ['train', 'evolve', 'refine', 'rollback', 'manual']
      const source = sources.includes(b.source as ExpertProposalSource)
        ? (b.source as ExpertProposalSource)
        : 'manual'
      const proposal = createExpertProposal(expertId, {
        title: b.title ? String(b.title) : undefined,
        source,
        candidate: String(b.candidate || ''),
        reason: b.reason ? String(b.reason) : undefined,
        baseVersion: typeof b.base_version === 'number' ? b.base_version : undefined,
      })
      return ok({ proposal })
    } catch (e) {
      return fail(errMsg(e))
    }
  }
  if (p === '/api/experts/integrity' && method === 'POST') {
    const miss = needId()
    if (miss) return miss
    if (!readExpertProfile(expertId)) return fail(`expert not found: ${expertId}`)
    const integrity =
      b.action === 'repair'
        ? repairExpertIntegrity(expertId)
        : verifyExpertIntegrity(expertId)
    return ok({ integrity })
  }

  // ===== 索引演化（ERM）：KeyStore / 检索预演 / 渐进演化 =====
  if (p === '/api/experts/index' && method === 'GET') {
    const miss = needId()
    if (miss) return miss
    if (!readExpertProfile(expertId)) return fail(`expert not found: ${expertId}`)
    return ok({ ...indexSnapshot(expertId) })
  }
  if (p === '/api/experts/index/evolve' && method === 'POST') {
    const miss = needId()
    if (miss) return miss
    if (!readExpertProfile(expertId)) return fail(`expert not found: ${expertId}`)
    try {
      const result = evolveExpertIndex(expertId)
      return ok({ result, ...indexSnapshot(expertId) })
    } catch (e) {
      return fail(errMsg(e))
    }
  }
  if (p === '/api/experts/index/search' && method === 'POST') {
    const miss = needId()
    if (miss) return miss
    if (!readExpertProfile(expertId)) return fail(`expert not found: ${expertId}`)
    const query = String(b.query || '').trim()
    if (!query) return fail('query required')
    const limit = typeof b.limit === 'number' ? b.limit : undefined
    const budgetChars = typeof b.budget_chars === 'number' ? b.budget_chars : undefined
    const r = searchExpertWiki(expertId, query, { limit, budgetChars })
    return ok({ hits: r.hits, chars: r.chars })
  }

  return null
}
