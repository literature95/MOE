// HTML 世界 HTTP 路由：列表 / 导入 / 读取 / 重命名 / 删除。
// 全部挂在 /api/worlds/* 下，由 router.ts 的 dispatch 统一转发。
import {
  deleteWorld,
  getWorld,
  importWorld,
  listWorlds,
  readWorldHtml,
  renameWorld,
  worldsRoot,
} from './store'
import { getWorldStructure, hasWorldStructure, learnWorldStructure } from './structure'

export interface WorldRouteRequest {
  method: string
  path: string
  query?: Record<string, unknown>
  body?: unknown
}

export interface WorldRouteResult {
  status: number
  data: unknown
}

function ok(data: Record<string, unknown>): WorldRouteResult {
  return { status: 200, data: { ok: true, ...data } }
}
function fail(error: string, extra?: Record<string, unknown>): WorldRouteResult {
  return { status: 200, data: { ok: false, error, ...(extra || {}) } }
}
function str(v: unknown, fallback = ''): string {
  return v === undefined || v === null ? fallback : String(v)
}

export function handleWorldRoutes(req: WorldRouteRequest): WorldRouteResult | null {
  const p = req.path
  if (p !== '/api/worlds' && !p.startsWith('/api/worlds/')) return null
  const method = String(req.method || 'GET').toUpperCase()
  const body = (req.body || {}) as Record<string, unknown>
  const query = req.query || {}

  if (p === '/api/worlds/list' && method === 'GET') {
    const worlds = listWorlds().map((w) => ({ ...w, learned: hasWorldStructure(w.id) }))
    return ok({ worlds, dir: worldsRoot() })
  }

  if (p === '/api/worlds/import' && method === 'POST') {
    try {
      const world = importWorld({
        html: typeof body.html === 'string' ? body.html : undefined,
        path: typeof body.path === 'string' ? body.path : undefined,
        title: typeof body.title === 'string' ? body.title : undefined,
        source: typeof body.source === 'string' ? body.source : undefined,
      })
      return ok({ world })
    } catch (e) {
      return fail(String((e as Error).message || e))
    }
  }

  if (p === '/api/worlds/read' && method === 'GET') {
    const id = str(query.id)
    const found = readWorldHtml(id)
    if (!found) return fail('世界不存在')
    return ok({ world: found.world, html: found.html })
  }

  if (p === '/api/worlds/rename' && method === 'POST') {
    const world = renameWorld(str(body.id), str(body.title))
    if (!world) return fail('世界不存在或名称为空')
    return ok({ world })
  }

  if (p === '/api/worlds/delete' && method === 'POST') {
    const id = str(body.id)
    if (!getWorld(id)) return fail('世界不存在')
    return deleteWorld(id) ? ok({ id }) : fail('删除失败')
  }

  if (p === '/api/worlds/learn' && method === 'POST') {
    const id = str(body.id)
    const structure = learnWorldStructure(id)
    if (!structure) return fail('世界不存在')
    return ok({ structure })
  }

  if (p === '/api/worlds/structure' && method === 'GET') {
    const id = str(query.id)
    if (!getWorld(id)) return fail('世界不存在')
    return ok({ structure: getWorldStructure(id) })
  }

  return fail('未知的 html 世界路由')
}
