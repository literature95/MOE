// 专家知识底座 → Obsidian 原生图谱数据模型（纯数据与分组配色，不含渲染）
// 节点：MoE.md（核心手册）+ 技能补充 + sources/ + notes/ + wiki/；边：溯源 + [[双链]] + 手册关联
import type { ExpertKnowledgeSnapshot } from '../api-experts'

export type GraphNodeKind = 'core' | 'wiki' | 'note' | 'source' | 'skill'
export type GraphEdgeKind = 'evidence' | 'wikilink' | 'schema'

export interface GraphNode {
  id: string
  label: string
  path?: string
  kind: GraphNodeKind
  reviewRequired: boolean
  deg: number
}

export interface GraphEdge {
  source: string
  target: string
  kind: GraphEdgeKind
}

export const CORE_ID = 'MoE.md'

// 分组配色：color 用于暗色主题，lightColor 用于浅色（白底）主题保证对比度
export const GRAPH_GROUPS: Record<GraphNodeKind, { label: string; short: string; color: string; lightColor: string }> = {
  core: { label: 'MoE.md 核心手册', short: '核心手册', color: '#a882ff', lightColor: '#7c3aed' },
  wiki: { label: 'wiki 知识页', short: 'wiki 知识', color: '#027aff', lightColor: '#2563eb' },
  note: { label: 'notes 协作笔记', short: 'notes 笔记', color: '#53dfdd', lightColor: '#0891b2' },
  source: { label: 'sources 原始证据', short: 'sources 证据', color: '#e9973f', lightColor: '#d97706' },
  skill: { label: '技能补充 skills', short: '技能补充', color: '#44cf6e', lightColor: '#16a34a' },
}

export function groupColor(kind: GraphNodeKind, dark: boolean): string {
  const g = GRAPH_GROUPS[kind]
  return dark ? g.color : g.lightColor
}

export const GROUP_ORDER: GraphNodeKind[] = ['core', 'wiki', 'note', 'source', 'skill']

export function buildExpertGraph(
  snap: ExpertKnowledgeSnapshot | null,
  coreText: string
): { nodes: GraphNode[]; edges: GraphEdge[] } {
  if (!snap) return { nodes: [], edges: [] }
  const nodes: GraphNode[] = []
  const byId = new Map<string, GraphNode>()
  const addNode = (id: string, label: string, kind: GraphNodeKind, path: string | undefined, reviewRequired: boolean) => {
    if (byId.has(id)) return
    const n: GraphNode = { id, label, kind, path, reviewRequired, deg: 0 }
    nodes.push(n)
    byId.set(id, n)
  }

  addNode(CORE_ID, CORE_ID, 'core', CORE_ID, false)
  for (const skillName of snap.supplementSkills || []) {
    addNode(`skill:${skillName}`, skillName, 'skill', skillName, false)
  }
  for (const s of snap.sources) {
    addNode(`sources/${s.path}`, s.path.replace(/\.md$/, ''), 'source', s.path, false)
  }
  for (const d of snap.notes) {
    addNode(d.path, d.title || d.path, 'note', d.path, d.provenance.review_required)
  }
  for (const d of snap.pages) {
    addNode(d.path, d.title || d.path, 'wiki', d.path, d.provenance.review_required)
  }

  // 双链目标索引：path / 去 .md path / slug / title / basename 均可解析
  const lookup = new Map<string, string>()
  const bindKey = (k: string | undefined, id: string) => {
    if (!k) return
    const key = k.trim().toLowerCase()
    if (key && !lookup.has(key)) lookup.set(key, id)
  }
  for (const d of [...snap.notes, ...snap.pages]) {
    bindKey(d.path, d.path)
    bindKey(d.path.replace(/\.md$/, ''), d.path)
    bindKey(d.slug, d.path)
    bindKey(d.title, d.path)
    bindKey(d.path.split('/').pop()?.replace(/\.md$/, ''), d.path)
  }
  bindKey('MoE.md', CORE_ID)
  bindKey('MoE', CORE_ID)
  bindKey('CLAUDE.md', CORE_ID)
  bindKey('CLAUDE', CORE_ID)
  const resolveTarget = (raw: string): string | undefined => {
    const t = raw.trim().replace(/^\.\//, '').replace(/\\/g, '/')
    return lookup.get(t.toLowerCase()) || lookup.get(`${t.toLowerCase()}.md`)
  }

  const pairMap = new Map<string, GraphEdge>()
  const addEdge = (source: string, target: string, kind: GraphEdgeKind) => {
    if (source === target || !byId.has(source) || !byId.has(target)) return
    const [a, b] = source < target ? [source, target] : [target, source]
    const key = `${a}::${b}`
    const rank = (k: GraphEdgeKind) => (k === 'evidence' ? 3 : k === 'wikilink' ? 2 : 1)
    const prev = pairMap.get(key)
    if (!prev || rank(kind) > rank(prev.kind)) pairMap.set(key, { source: a, target: b, kind })
  }

  for (const d of [...snap.notes, ...snap.pages]) {
    for (const ref of d.provenance.sources) {
      if (ref === CORE_ID || ref === 'CLAUDE.md') addEdge(CORE_ID, d.path, 'schema')
      else if (byId.has(ref)) addEdge(ref, d.path, 'evidence')
    }
    for (const m of d.body.matchAll(/\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g)) {
      const target = resolveTarget(m[1])
      if (target) addEdge(d.path, target, 'wikilink')
    }
    // 手册正文直接提及的知识标题 → 手册弱关联
    if (d.title.length >= 2 && coreText.includes(d.title)) {
      addEdge(CORE_ID, d.path, 'schema')
    }
  }
  for (const m of coreText.matchAll(/\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g)) {
    const target = resolveTarget(m[1])
    if (target) addEdge(CORE_ID, target, 'wikilink')
  }
  for (const skillName of snap.supplementSkills || []) {
    addEdge(CORE_ID, `skill:${skillName}`, 'schema')
  }

  const edges = [...pairMap.values()]
  for (const e of edges) {
    byId.get(e.source)!.deg += 1
    byId.get(e.target)!.deg += 1
  }
  return { nodes, edges }
}
