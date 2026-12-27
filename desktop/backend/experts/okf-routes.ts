// OKF v0.3 专家记忆库 HTTP 路由（挂载于 router.ts dispatch 入口，避免主路由继续膨胀）
import { applyOkfCorrection, planOkfCorrection, okfCorrectionSummary } from './okf-correct'
import { applyOkfDistill, compileOkfDraft } from './okf-distill'
import { lintOkfSummary } from './okf-lint'
import { queryOkfVault, checkOkfDuplicate } from './okf-query'
import {
  approveOkfHuman,
  ensureOkfVault,
  getOkfNote,
  okfVaultStats,
  readOkfIndexAnchor,
  rebuildOkfIndexes,
  saveOkfNote,
} from './okf-vault'
import { readExpertProfile } from './wiki'
import { refreshMoeSnapshot } from './moe-snapshot'

export interface OkfRouteRequest {
  method: string
  path: string
  query?: Record<string, unknown>
  body?: unknown
}

export interface OkfRouteResult {
  status: number
  data: unknown
}

function ok(data: unknown): OkfRouteResult {
  return { status: 200, data: { ok: true, ...(data as Record<string, unknown>) } }
}
function fail(error: string): OkfRouteResult {
  return { status: 200, data: { ok: false, error } }
}

export function handleOkfRoutes(req: OkfRouteRequest): OkfRouteResult | null {
  const { method, path: p, query: q, body } = req
  if (!p.startsWith('/api/experts/okf/')) return null
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>
  const expertId = String(q?.expert_id || b.expert_id || '').trim()
  if (!expertId) return fail('expert_id required')
  if (!readExpertProfile(expertId)) return fail(`expert not found: ${expertId}`)
  const str = (v: unknown, fallback = ''): string => (v === undefined ? fallback : String(v))

  try {
    if (p === '/api/experts/okf/index' && method === 'GET') {
      ensureOkfVault(expertId)
      return ok({ anchor: readOkfIndexAnchor(expertId), stats: okfVaultStats(expertId) })
    }
    if (p === '/api/experts/okf/note' && method === 'GET') {
      const rel = str(q?.path)
      const note = getOkfNote(expertId, rel)
      return note ? ok({ note }) : fail(`note not found: ${rel}`)
    }
    if (p === '/api/experts/okf/lint' && method === 'GET') {
      return ok({ summary: lintOkfSummary(expertId) })
    }
    if (p === '/api/experts/okf/reindex' && method === 'POST') {
      rebuildOkfIndexes(expertId)
      return ok({ anchor: readOkfIndexAnchor(expertId), summary: lintOkfSummary(expertId) })
    }
    if (p === '/api/experts/okf/query' && method === 'POST') {
      const text = str(b.query)
      if (!text) return fail('query required')
      return ok({
        result: queryOkfVault(expertId, text, {
          limit: Number(b.limit) || 4,
          budgetChars: Number(b.budget_chars) || 2400,
          expandHops: b.expand_hops === false ? 0 : 1,
        }),
      })
    }
    if (p === '/api/experts/okf/duplicate' && method === 'POST') {
      return ok({ check: checkOkfDuplicate(expertId, str(b.title)) })
    }
    if (p === '/api/experts/okf/correct' && method === 'POST') {
      const plan = planOkfCorrection(expertId, { stale: str(b.stale), fact: str(b.fact), target: str(b.target) })
      if (b.apply !== true) return ok({ plan, summary: okfCorrectionSummary(plan) })
      return ok({ result: applyOkfCorrection(expertId, plan), summary: okfCorrectionSummary(plan) })
    }
    if (p === '/api/experts/okf/approve' && method === 'POST') {
      const note = approveOkfHuman(expertId, str(b.path), str(b.by, 'human'))
      if (!note) return fail(`note not found: ${str(b.path)}`)
      // 人工确认是事件：确认后的知识进入 MoE.md 当前状态快照
      let snapshot: { changed: boolean; version: number } | null = null
      try {
        snapshot = refreshMoeSnapshot(expertId, 'human-approved')
      } catch (e) {
        console.warn('[moe-snapshot] 刷新失败:', (e as Error).message)
      }
      return ok({ note, snapshot })
    }
    if (p === '/api/experts/okf/distill' && method === 'POST') {
      const title = str(b.title).trim()
      const bodyText = str(b.body).trim()
      if (!title || !bodyText) return fail('title and body required')
      const result = applyOkfDistill(
        expertId,
        [
          {
            title,
            body: bodyText,
            description: str(b.description).slice(0, 140) || bodyText.replace(/[#*`>\n]/g, ' ').trim().slice(0, 140),
            tags: Array.isArray(b.tags) ? b.tags.map(String) : ['distill'],
            type: str(b.type, 'concept'),
            kind: 'lesson',
            sources: [],
          },
        ],
        str(b.origin, 'manual-distill')
      )
      return ok({ result })
    }
    if (p === '/api/experts/okf/save' && method === 'POST') {
      const relPath = str(b.path).trim()
      const title = str(b.title).trim()
      if (!relPath || !title) return fail('path and title required')
      const note = saveOkfNote(expertId, {
        relPath,
        title,
        body: str(b.body),
        description: str(b.description),
        tags: Array.isArray(b.tags) ? b.tags.map(String) : [],
        status: (b.status === 'stable' || b.status === 'deprecated' ? b.status : 'draft'),
      })
      return ok({ note })
    }
    if (p === '/api/experts/okf/refresh-snapshot' && method === 'POST') {
      const snapshot = refreshMoeSnapshot(expertId, str(b.reason, 'manual'))
      return ok({ snapshot })
    }
    if (p === '/api/experts/okf/compile' && method === 'POST') {
      return ok({ path: compileOkfDraft(expertId, str(b.path), str(b.section, 'concepts')) })
    }
    return null
  } catch (e) {
    return fail(String((e as Error).message || e))
  }
}
