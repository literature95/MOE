// Harness 组件化 HTTP 路由（挂载于 router.ts dispatch 入口，避免主路由继续膨胀）
import {
  harnessProfileSummaries,
  normalizeHarnessProfileId,
  selectHarnessProfile,
} from './registry'
import { formatHarnessUsageSummary, readHarnessUsage, summarizeHarnessUsage } from './usage'

export interface HarnessRouteRequest {
  method: string
  path: string
  query?: Record<string, unknown>
  body?: unknown
}

export interface HarnessRouteResult {
  status: number
  data: unknown
}

function ok(data: unknown): HarnessRouteResult {
  return { status: 200, data: { ok: true, ...(data as Record<string, unknown>) } }
}
function fail(error: string): HarnessRouteResult {
  return { status: 200, data: { ok: false, error } }
}

export function handleHarnessRoutes(req: HarnessRouteRequest): HarnessRouteResult | null {
  const { method, path: p, query: q, body } = req
  if (!p.startsWith('/api/harness/')) return null
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>

  try {
    if (p === '/api/harness/profiles' && method === 'GET') {
      return ok({ profiles: harnessProfileSummaries() })
    }

    if (p === '/api/harness/select' && method === 'POST') {
      const objective = String(b.objective || q?.objective || '').trim()
      if (!objective) return fail('objective required')
      const explicit = normalizeHarnessProfileId(b.profile || b.harness_profile)
      const auto = selectHarnessProfile(objective, String(b.extra || ''))
      const chosen = explicit ? { ...auto, id: explicit, auto: false } : { ...auto, auto: true }
      return ok({ profile: chosen })
    }

    if (p === '/api/harness/usage' && method === 'GET') {
      const limit = Number(q?.limit || 100)
      return ok({
        records: readHarnessUsage(Number.isFinite(limit) && limit > 0 ? limit : 100),
        summary: summarizeHarnessUsage(),
        text: formatHarnessUsageSummary(),
      })
    }

    return fail(`unknown harness route: ${method} ${p}`)
  } catch (e) {
    return fail(String((e as Error).message || e))
  }
}
