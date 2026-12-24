// 专家思维关系图谱 · 快照即完整图谱
import { request } from './api'
import type { ErmEdge, ErmNode } from './api-self-improving'

export interface MindSnapshotSummary {
  version: number
  generatedAt: string
  reason: string
  graphHash: string
  nodes: number
  edges: number
}

export interface MindGraphSnapshot {
  expertId: string
  version: number
  generatedAt: string
  reason: string
  graphHash: string
  nodes: ErmNode[]
  edges: ErmEdge[]
  stats: {
    material: number
    memory: number
    experience: number
    nodes: number
    edges: number
  }
}

export async function fetchExpertMindGraph(
  expertId: string,
  version?: number
): Promise<{ graph: MindGraphSnapshot; snapshots: MindSnapshotSummary[] }> {
  const r = await request<{ ok: boolean; graph?: MindGraphSnapshot; snapshots?: MindSnapshotSummary[]; error?: string }>(
    'GET',
    '/api/experts/mind-graph',
    { query: { expert_id: expertId, ...(version == null ? {} : { version: String(version) }) } }
  )
  if (!r.ok || !r.graph) throw new Error(r.error || '加载专家思维图谱失败')
  return { graph: r.graph, snapshots: r.snapshots || [] }
}
