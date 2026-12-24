// self-improving 技能 · ERM 实体关系只读审计 API
import { request } from './api'

export type ErmGroup =
  | 'confirmed' | 'pattern' | 'pending' | 'warm' | 'cold' | 'namespace' | 'event'
  | 'material' | 'memory' | 'experience'

export type ErmEntityType =
  | 'Namespace'
  | 'MemoryItem'
  | 'CorrectionEvent'
  | 'SourceRef'
  | 'HeartbeatRun'
  | 'ConsentRecord'
  | 'InstallRequest'
  | 'SourceDoc' | 'NoteDoc' | 'WikiDoc' | 'SupplementSkill'
  | 'ScopeDoc' | 'ArchiveDoc' | 'MemorySnapshot'
  | 'UsageEvent' | 'AuditEvent'

export interface ErmNodeMeta {
  content?: string
  used?: number
  at?: string
  type?: string
  kind?: string
  action?: string
  desc?: string
  note?: string
}

export interface ErmNode {
  id: string
  label: string
  group: ErmGroup
  entityType: ErmEntityType
  tier: 'HOT' | 'WARM' | 'COLD' | null
  status: string | null
  scope: string | null
  sourceFile?: string
  line?: number
  deg: number
  meta: ErmNodeMeta
}

export interface ErmEdge {
  source: string
  target: string
  kind: string
}

export interface SelfImprovingErmSnapshot {
  source: 'live' | 'demo'
  rootDir: string
  skillDir: string | null
  skillInstalled: boolean
  generatedAt: string
  heartbeat: { lastRunAt: string; lastResult: string } | null
  stats: {
    hot: number
    warm: number
    cold: number
    pending: number
    namespaces: number
    events: number
    nodes: number
    edges: number
  }
  nodes: ErmNode[]
  edges: ErmEdge[]
}

export async function fetchSelfImprovingErm(dir?: string): Promise<SelfImprovingErmSnapshot> {
  const q = dir && dir.trim() ? { dir: dir.trim() } : undefined
  const r = await request<{ ok: boolean; erm?: SelfImprovingErmSnapshot; error?: string }>(
    'GET',
    '/api/skills/self-improving/erm',
    { query: q }
  )
  if (!r.ok || !r.erm) throw new Error(r.error || '加载 ERM 投影失败')
  return r.erm
}
