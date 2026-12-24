// self-improving ERM 图谱 · 分组配色、关系样式与查询语法（纯数据模型，零副作用）
import type { ErmEdge, ErmEntityType, ErmGroup, ErmNode, SelfImprovingErmSnapshot } from '../api-self-improving'

export const ERM_GROUPS: Record<ErmGroup, { label: string; color: string; lightColor: string }> = {
  confirmed: { label: 'HOT · Confirmed', color: '#a882ff', lightColor: '#7c3aed' },
  pattern: { label: 'HOT · Active Pattern', color: '#8b6df5', lightColor: '#6d28d9' },
  pending: { label: 'Pending · 待确认', color: '#e9973f', lightColor: '#d97706' },
  warm: { label: 'WARM · Project / Domain', color: '#44cf6e', lightColor: '#16a34a' },
  cold: { label: 'COLD · Archived', color: '#6e6e6e', lightColor: '#52525b' },
  namespace: { label: 'Namespace', color: '#027aff', lightColor: '#1d4ed8' },
  event: { label: 'Events / Sources', color: '#53dfdd', lightColor: '#0891b2' },
  material: { label: '教材层', color: '#3ecf7e', lightColor: '#16a34a' },
  memory: { label: '记忆层', color: '#f0c33c', lightColor: '#ca8a04' },
  experience: { label: '经历层', color: '#f06a6a', lightColor: '#dc2626' },
}

export const ERM_GROUP_ZH: Partial<Record<ErmGroup, string>> = {
  confirmed: 'HOT · 已确认',
  pattern: 'HOT · 活跃模式',
  pending: '待确认',
  warm: 'WARM · 项目/领域',
  cold: 'COLD · 已归档',
  namespace: '命名空间',
  event: '事件 / 来源',
}

export const ERM_ENTITY_ZH: Record<string, string> = {
  Namespace: '命名空间',
  MemoryItem: '记忆条目',
  CorrectionEvent: '纠正事件',
  SourceRef: '来源出处',
  HeartbeatRun: '心跳运行',
  ConsentRecord: '授权记录',
  InstallRequest: '安装请求',
  SourceDoc: '原始教材',
  NoteDoc: '协作笔记',
  WikiDoc: '知识页',
  SupplementSkill: '补充技能',
  ScopeDoc: '作用域规则',
  ArchiveDoc: '归档文档',
  MemorySnapshot: '记忆快照',
  UsageEvent: '使用事件',
  AuditEvent: '审计事件',
}

export function entityLabel(type: string, lang: 'both' | 'zh' | 'en' = 'both'): string {
  const zh = ERM_ENTITY_ZH[type] || type
  if (lang === 'zh') return zh
  if (lang === 'en') return type
  return zh === type ? type : `${zh} · ${type}`
}

export function relLabel(kind: string, lang: 'both' | 'zh' | 'en' = 'both'): string {
  const zh = relStyle(kind).label
  if (lang === 'zh') return zh
  if (lang === 'en') return kind
  return `${zh} · ${kind}`
}

export const ERM_GROUP_ORDER: ErmGroup[] = [
  'confirmed',
  'pattern',
  'pending',
  'warm',
  'cold',
  'namespace',
  'event',
]

export const MIND_GROUP_ORDER: ErmGroup[] = ['material', 'memory', 'experience']

export const MIND_ENTITY_ORDER: ErmEntityType[] = [
  'SourceDoc', 'NoteDoc', 'WikiDoc', 'SupplementSkill',
  'Namespace', 'MemoryItem', 'ScopeDoc', 'ArchiveDoc', 'MemorySnapshot',
  'CorrectionEvent', 'SourceRef', 'HeartbeatRun', 'UsageEvent', 'AuditEvent',
]

export function ermGroupColor(group: ErmGroup, dark: boolean): string {
  const g = ERM_GROUPS[group] || ERM_GROUPS.event
  return dark ? g.color : g.lightColor
}

export interface RelStyle {
  label: string
  color: string
  dash: number[]
  arrow: boolean
  priority: number
}

export const REL_STYLES: Record<string, RelStyle> = {
  overrides: { label: '覆盖冲突', color: '#e06c75', dash: [], arrow: true, priority: 100 },
  derived_from: { label: '纠正来源', color: '#a882ff', dash: [3, 2.5], arrow: true, priority: 90 },
  inherited: { label: '命名空间继承', color: '#2f7cf6', dash: [6, 4], arrow: true, priority: 80 },
  requires_consent: { label: '需用户授权', color: '#e9973f', dash: [], arrow: true, priority: 72 },
  replaced_by: { label: '被新规则替代', color: '#7c8ba1', dash: [8, 4], arrow: true, priority: 65 },
  affected: { label: '维护动作影响', color: '#44cf6e', dash: [4, 3], arrow: true, priority: 60 },
  from_source: { label: '上下文出处', color: '#38b2ac', dash: [2, 3], arrow: true, priority: 50 },
  scoped_to: { label: '作用域归属', color: '#5b8def', dash: [], arrow: false, priority: 40 },
  reviewed: { label: '心跳复核', color: '#53dfdd', dash: [5, 4], arrow: false, priority: 30 },
  related: { label: '弱相关', color: '#94a3b8', dash: [2, 3], arrow: false, priority: 20 },
}

const FALLBACK_REL: RelStyle = { label: '关系', color: '#8b95a5', dash: [], arrow: false, priority: 10 }

export function normalizeRelKind(kind: string): string {
  return kind === 'inherits' ? 'inherited' : kind
}

export function relStyle(kind: string): RelStyle {
  return REL_STYLES[normalizeRelKind(kind)] || FALLBACK_REL
}

export const ENTITY_TYPE_ORDER: ErmEntityType[] = Array.from(
  new Set<ErmEntityType>([
    'Namespace',
    'MemoryItem',
    'CorrectionEvent',
    'SourceRef',
    'HeartbeatRun',
    'ConsentRecord',
    'InstallRequest',
    ...MIND_ENTITY_ORDER,
  ])
)

export interface ErmGraphData {
  nodes: ErmNode[]
  edges: ErmEdge[] // 全量关系（含同一节点对上的多种关系，供详情/查询）
  renderEdges: ErmEdge[] // 画布绘制用的主关系（每个无序节点对取语义优先级最高的一条，避免平行线重叠）
  adj: Map<string, Array<{ id: string; kind: string; dir: 'out' | 'in' }>>
  relCounts: Map<string, number>
}

export function buildErmGraph(snap: SelfImprovingErmSnapshot | null): ErmGraphData {
  const nodes = snap ? snap.nodes : []
  const nodeIds = new Set(nodes.map((n) => n.id))
  const pairMap = new Map<string, ErmEdge>()
  const tripleKeys = new Set<string>()
  const edges: ErmEdge[] = []
  const adj = new Map<string, Array<{ id: string; kind: string; dir: 'out' | 'in' }>>()
  const relCounts = new Map<string, number>()

  for (const n of nodes) adj.set(n.id, [])
  for (const raw of snap ? snap.edges : []) {
    if (!nodeIds.has(raw.source) || !nodeIds.has(raw.target) || raw.source === raw.target) continue
    const kind = normalizeRelKind(raw.kind)
    const triple = `${raw.source}|${raw.target}|${kind}`
    if (tripleKeys.has(triple)) continue
    tripleKeys.add(triple)
    edges.push({ source: raw.source, target: raw.target, kind })
    relCounts.set(kind, (relCounts.get(kind) || 0) + 1)

    adj.get(raw.source)!.push({ id: raw.target, kind, dir: 'out' })
    adj.get(raw.target)!.push({ id: raw.source, kind, dir: 'in' })

    const [a, b] = raw.source < raw.target ? [raw.source, raw.target] : [raw.target, raw.source]
    const pKey = `${a}::${b}`
    const prev = pairMap.get(pKey)
    if (!prev || relStyle(kind).priority > relStyle(prev.kind).priority) {
      pairMap.set(pKey, { source: raw.source, target: raw.target, kind })
    }
  }

  return { nodes, edges, renderEdges: [...pairMap.values()], adj, relCounts }
}

/** 支持 key:value 与自由文本混排的审计查询：group:/tier:/status:/type:/scope:/rel:/file: */
export function matchErmQuery(node: ErmNode, query: string, adj: Map<string, Array<{ kind: string }>>): boolean {
  const q = query.trim()
  if (!q) return true
  const tokens = q.split(/\s+/).filter(Boolean)
  for (const token of tokens) {
    const lower = token.toLowerCase()
    const colon = lower.indexOf(':')
    if (colon > 0 && colon < lower.length - 1) {
      const key = lower.slice(0, colon)
      const val = lower.slice(colon + 1)
      if (key === 'group') {
        if (node.group.toLowerCase() !== val && !ERM_GROUPS[node.group].label.toLowerCase().includes(val)) return false
        continue
      }
      if (key === 'tier') {
        if ((node.tier || '').toLowerCase() !== val) return false
        continue
      }
      if (key === 'status') {
        if (!(node.status || '').toLowerCase().includes(val)) return false
        continue
      }
      if (key === 'type' || key === 'entity') {
        if (!node.entityType.toLowerCase().includes(val)) return false
        continue
      }
      if (key === 'scope') {
        if (!(node.scope || '').toLowerCase().includes(val)) return false
        continue
      }
      if (key === 'rel' || key === 'edge') {
        const want = normalizeRelKind(val)
        if (!(adj.get(node.id) || []).some((a) => a.kind === want)) return false
        continue
      }
      if (key === 'file') {
        if (!(node.sourceFile || '').toLowerCase().includes(val)) return false
        continue
      }
    }
    const hay = [node.label, node.meta.content, node.meta.desc, node.meta.note, node.meta.type, node.scope, node.status]
      .filter(Boolean)
      .join(' ')
      .toLowerCase()
    if (!hay.includes(lower)) return false
  }
  return true
}
