// 项目（工作区）层记忆 HTTP 路由：挂载于 router.ts dispatch 入口。
// 与专家层 OKF 路由平级，互不干扰。
import {
  approveProjectNote,
  buildProjectInjection,
  checkProjectDuplicate,
  deprecateProjectNote,
  ensureProjectVault,
  listProjectNotes,
  projectMemoryStats,
  readProjectTruth,
  rebuildProjectIndex,
  searchProjectMemory,
  writeProjectNote,
} from './project-memory'
import { distillMissionToProject } from './project-distill'
import { loadMission } from '../missions/store'

export interface ProjectRouteRequest {
  method: string
  path: string
  query?: Record<string, unknown>
  body?: unknown
}

export interface ProjectRouteResult {
  status: number
  data: unknown
}

function ok(data: unknown): ProjectRouteResult {
  return { status: 200, data: { ok: true, ...(data as Record<string, unknown>) } }
}
function fail(error: string): ProjectRouteResult {
  return { status: 200, data: { ok: false, error } }
}

function wsOf(q: Record<string, unknown> | undefined, b: Record<string, unknown>): string {
  return String(b.workspace ?? q?.workspace ?? '').trim()
}

export function handleProjectRoutes(req: ProjectRouteRequest): ProjectRouteResult | null {
  const { method, path: p, query: q, body } = req
  if (!p.startsWith('/api/project/')) return null
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>

  // 列表 + 统计
  if (p === '/api/project/memory' && method === 'GET') {
    const ws = wsOf(q, b)
    if (!ws) return fail('workspace 必填')
    ensureProjectVault(ws)
    return ok({
      workspace: ws,
      notes: listProjectNotes(ws),
      truth: readProjectTruth(ws),
      stats: projectMemoryStats(ws),
    })
  }

  // 初始化目录
  if (p === '/api/project/init' && method === 'POST') {
    const ws = wsOf(q, b)
    if (!ws) return fail('workspace 必填')
    const root = ensureProjectVault(ws)
    return ok({ workspace: ws, root, stats: projectMemoryStats(ws) })
  }

  // 重建索引
  if (p === '/api/project/reindex' && method === 'POST') {
    const ws = wsOf(q, b)
    if (!ws) return fail('workspace 必填')
    rebuildProjectIndex(ws)
    return ok({ workspace: ws, stats: projectMemoryStats(ws) })
  }

  // 检索
  if (p === '/api/project/query' && method === 'POST') {
    const ws = wsOf(q, b)
    if (!ws) return fail('workspace 必填')
    const query = String(b.query ?? q?.query ?? '').trim()
    if (!query) return fail('query 必填')
    const hits = searchProjectMemory(ws, query, Number(b.limit ?? 5) || 5)
    return ok({ workspace: ws, query, hits })
  }

  // 注入块预览（调试用）
  if (p === '/api/project/injection' && method === 'POST') {
    const ws = wsOf(q, b)
    if (!ws) return fail('workspace 必填')
    const query = String(b.query ?? q?.query ?? '').trim()
    const text = buildProjectInjection(ws, query, {
      budgetChars: Number(b.budgetChars ?? 2400) || 2400,
    })
    return ok({ workspace: ws, text, chars: text.length })
  }

  // 查重
  if (p === '/api/project/duplicate' && method === 'POST') {
    const ws = wsOf(q, b)
    if (!ws) return fail('workspace 必填')
    const title = String(b.title ?? '').trim()
    if (!title) return fail('title 必填')
    return ok({ workspace: ws, ...checkProjectDuplicate(ws, title) })
  }

  // 写入（AI 写待审草稿；人工确认传 verifiedBy）
  if (p === '/api/project/note' && method === 'POST') {
    const ws = wsOf(q, b)
    if (!ws) return fail('workspace 必填')
    const title = String(b.title ?? '').trim()
    const content = String(b.content ?? '').trim()
    if (!title || !content) return fail('title 与 content 必填')
    const verifiedBy = b.verifiedBy ? String(b.verifiedBy).trim() : undefined
    const r = writeProjectNote(ws, {
      title,
      content,
      kind: (b.kind as never) || undefined,
      description: b.description ? String(b.description) : undefined,
      tags: Array.isArray(b.tags) ? (b.tags as unknown[]).map(String) : undefined,
      reviewRequired: verifiedBy ? false : true,
      verifiedBy,
    })
    if (!r.ok) return fail(r.error || '写入失败')
    return ok({ workspace: ws, ...r, stats: projectMemoryStats(ws) })
  }

  // 人工确认
  if (p === '/api/project/approve' && method === 'POST') {
    const ws = wsOf(q, b)
    if (!ws) return fail('workspace 必填')
    const relPath = String(b.path ?? '').trim()
    if (!relPath) return fail('path 必填')
    const r = approveProjectNote(ws, relPath, String(b.by ?? 'human'))
    if (!r.ok) return fail(r.error || '确认失败')
    return ok({ workspace: ws, ...r, stats: projectMemoryStats(ws) })
  }

  // 弃用
  if (p === '/api/project/deprecate' && method === 'POST') {
    const ws = wsOf(q, b)
    if (!ws) return fail('workspace 必填')
    const relPath = String(b.path ?? '').trim()
    if (!relPath) return fail('path 必填')
    const done = deprecateProjectNote(ws, relPath, String(b.reason ?? ''))
    if (!done) return fail('条目不存在')
    return ok({ workspace: ws, stats: projectMemoryStats(ws) })
  }

  // 任务经历蒸馏进项目层
  if (p === '/api/project/distill' && method === 'POST') {
    const missionId = String(b.missionId ?? q?.missionId ?? '').trim()
    if (!missionId) return fail('missionId 必填')
    const mission = loadMission(missionId)
    if (!mission) return fail('任务不存在')
    const r = distillMissionToProject(mission)
    return ok({ missionId, ...r, stats: projectMemoryStats(r.workspace) })
  }

  return null
}
