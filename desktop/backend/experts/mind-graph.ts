// 专家思维关系图谱 · 教材层(绿) / 记忆层(黄) / 经历层(红) 三层投影与图谱快照
// 快照即完整图谱：每次图谱内容变化时自动保留一版到 governance/snapshots/，绝不改正文。
import fs from 'fs'
import path from 'path'
import { getExpertDir, readCore } from './wiki'
import { readJson, writeJson } from '../store/io'
import type { ErmEdge, ErmEntityType, ErmGroup, ErmNode, ErmNodeMeta } from '../skills/self-improving-erm'

export type MindGroup = Extract<ErmGroup, 'material' | 'memory' | 'experience'>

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

export interface MindSnapshotSummary {
  version: number
  generatedAt: string
  reason: string
  graphHash: string
  nodes: number
  edges: number
}

function hashId(text: string): string {
  let h = 2166136261
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return (h >>> 0).toString(16).slice(0, 10)
}

function shortLabel(text: string, max = 28): string {
  const clean = text.replace(/\s+/g, ' ').replace(/^[-*#>\d.\s]+/, '').trim()
  if (!clean) return ''
  if (clean.length <= max) return clean
  const colon = clean.split(/[:：]/)[0].trim()
  if (colon.length >= 2 && colon.length <= max) return colon
  return clean.slice(0, max - 1) + '…'
}

function readLines(file: string, maxBytes = 1024 * 1024): string[] {
  try {
    const st = fs.statSync(file)
    if (!st.isFile() || st.size > maxBytes) return []
    return fs.readFileSync(file, 'utf8').split(/\r?\n/)
  } catch {
    return []
  }
}

function listMd(dir: string, max = 80): string[] {
  try {
    if (!fs.statSync(dir).isDirectory()) return []
    return fs.readdirSync(dir).filter((f) => f.endsWith('.md')).sort().slice(0, max)
  } catch {
    return []
  }
}

function frontmatterSources(lines: string[]): string[] {
  if (lines[0]?.trim() !== '---') return []
  const out: string[] = []
  for (let i = 1; i < Math.min(lines.length, 40); i++) {
    if (lines[i].trim() === '---') break
    const m = lines[i].match(/^\s*-\s*["']?([^"'\s]+)["']?\s*$/)
    if (m && /^(sources|wiki|notes)\//.test(m[1])) out.push(m[1])
  }
  return out
}

function wikiLinks(text: string): string[] {
  return [...text.matchAll(/\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g)].map((m) => m[1].trim())
}

const STOP = new Set(['the', 'and', 'for', 'with', 'from', 'overrides', 'global', 'use', 'using', '的', '使用', '项目', '全局', '优先', '覆盖'])
function tokens(text: string): string[] {
  const out = new Set<string>()
  for (const w of text.toLowerCase().split(/[^a-z0-9一-龥]+/)) {
    if (w.length >= 3 && !STOP.has(w) && !/^\d+$/.test(w)) out.add(w)
  }
  const cjk = text.replace(/[^一-龥]/g, '')
  for (let i = 0; i + 2 <= cjk.length; i++) {
    const bg = cjk.slice(i, i + 2)
    if (!STOP.has(bg)) out.add(bg)
  }
  return [...out]
}

function overlap(a: string, b: string): number {
  const ta = new Set(tokens(a))
  let score = 0
  for (const t of tokens(b)) if (ta.has(t)) score += t.length >= 4 ? 2 : 1
  return score
}

class Builder {
  nodes: ErmNode[] = []
  edges: ErmEdge[] = []
  byId = new Map<string, ErmNode>()
  byLabel = new Map<string, ErmNode>()
  edgeKeys = new Set<string>()

  addNode(input: {
    id: string
    label: string
    group: MindGroup
    entityType: ErmEntityType
    tier?: 'HOT' | 'WARM' | 'COLD' | null
    status?: string | null
    scope?: string | null
    sourceFile?: string
    line?: number
    meta?: ErmNodeMeta
  }): ErmNode {
    const prev = this.byId.get(input.id)
    if (prev) return prev
    const node: ErmNode = {
      id: input.id,
      label: input.label,
      group: input.group,
      entityType: input.entityType,
      tier: input.tier ?? null,
      status: input.status ?? null,
      scope: input.scope ?? null,
      sourceFile: input.sourceFile,
      line: input.line,
      deg: 0,
      meta: input.meta || {},
    }
    this.nodes.push(node)
    this.byId.set(node.id, node)
    if (node.label && !this.byLabel.has(node.label)) this.byLabel.set(node.label, node)
    return node
  }

  addEdge(source: string, target: string, kind: string): void {
    if (source === target || !this.byId.has(source) || !this.byId.has(target)) return
    const key = `${source}|${target}|${kind}`
    if (this.edgeKeys.has(key)) return
    this.edgeKeys.add(key)
    this.edges.push({ source, target, kind })
    this.byId.get(source)!.deg++
    this.byId.get(target)!.deg++
  }

  ns(name: string): ErmNode {
    const id = `ns:${name}`
    const scope = name === 'global' ? 'global' : name.startsWith('projects/') ? 'project' : name.startsWith('domains/') ? 'domain' : 'archive'
    return this.addNode({
      id,
      label: name,
      group: 'memory',
      entityType: 'Namespace',
      scope,
      sourceFile: name === 'global' ? 'memory.md' : `${name}.md`,
      meta: { desc: `${scope} 命名空间` },
    })
  }
}

function buildGraph(expertId: string): { nodes: ErmNode[]; edges: ErmEdge[]; reason: string } {
  const root = getExpertDir(expertId)
  const b = new Builder()

  // 命名空间骨架
  b.ns('global')
  b.ns('archive')
  for (const f of listMd(path.join(root, 'domains'))) b.ns(`domains/${f.replace(/\.md$/, '')}`)
  for (const f of listMd(path.join(root, 'projects'))) b.ns(`projects/${f.replace(/\.md$/, '')}`)
  for (const n of b.nodes.filter((x) => x.entityType === 'Namespace')) {
    const name = n.label
    const parent = name.startsWith('projects/')
      ? b.byId.has('ns:domains/code') ? 'ns:domains/code' : 'ns:global'
      : name !== 'global' ? 'ns:global' : null
    if (parent) b.addEdge(n.id, parent, 'inherited')
  }

  // 教材层：sources / notes / wiki / skills 补充
  const manifest = readJson<{ files?: Record<string, { sha256?: string; chars?: number }> }>(
    path.join(root, 'sources', 'manifest.json'),
    { files: {} }
  )
  const sourceNames = new Set(Object.keys(manifest.files || {}))
  for (const f of listMd(path.join(root, 'sources'))) sourceNames.add(f)
  for (const f of [...sourceNames].sort()) {
    const file = `sources/${f}`
    b.addNode({
      id: `src:${f}`,
      label: shortLabel(f.replace(/\.md$/, ''), 26),
      group: 'material',
      entityType: 'SourceDoc',
      sourceFile: file,
      meta: { desc: `不可变原件 · ${(manifest.files?.[f]?.chars || 0)} 字` },
    })
  }
  for (const f of listMd(path.join(root, 'notes'))) {
    const file = `notes/${f}`
    const lines = readLines(path.join(root, file))
    const title = lines.find((l) => /^#\s+/.test(l))?.replace(/^#\s+/, '').trim() || f.replace(/\.md$/, '')
    const node = b.addNode({
      id: `note:${f}`,
      label: shortLabel(title, 26),
      group: 'material',
      entityType: 'NoteDoc',
      status: lines.some((l) => /review_required:\s*true/.test(l)) ? 'pending' : 'confirmed',
      sourceFile: file,
      meta: { desc: '协作笔记', note: lines.slice(0, 6).join(' ') },
    })
    for (const s of frontmatterSources(lines)) b.addEdge(node.id, `src:${path.basename(s)}`, 'derived_from')
  }
  const wikiDirs: Array<['concepts' | 'entities' | 'comparisons', ErmEntityType]> = [
    ['concepts', 'WikiDoc'],
    ['entities', 'WikiDoc'],
    ['comparisons', 'WikiDoc'],
  ]
  for (const [dir, etype] of wikiDirs) {
    for (const f of listMd(path.join(root, 'wiki', dir))) {
      const file = `wiki/${dir}/${f}`
      const lines = readLines(path.join(root, file))
      const title = lines.find((l) => /^#\s+/.test(l))?.replace(/^#\s+/, '').trim() || f.replace(/\.md$/, '')
      const node = b.addNode({
        id: `wiki:${dir}/${f}`,
        label: shortLabel(title, 26),
        group: 'material',
        entityType: etype,
        status: lines.some((l) => /review_required:\s*true/.test(l)) ? 'pending' : 'confirmed',
        sourceFile: file,
        meta: { kind: dir, desc: '知识页' },
      })
      for (const s of frontmatterSources(lines)) b.addEdge(node.id, `src:${path.basename(s)}`, 'derived_from')
      for (const link of wikiLinks(lines.join('\n'))) {
        const anchor = b.byLabel.get(link)
        if (anchor) b.addEdge(node.id, anchor.id, 'related')
      }
    }
  }
  const skills = readJson<{ skills?: string[] }>(path.join(root, 'schema', 'skills.json'), { skills: [] })
  for (const name of skills.skills || []) {
    const n = b.addNode({
      id: `skill:${name}`,
      label: shortLabel(name, 26),
      group: 'material',
      entityType: 'SupplementSkill',
      sourceFile: 'schema/skills.json',
      meta: { desc: '补充技能' },
    })
    b.addEdge(n.id, 'ns:global', 'scoped_to')
  }

  // 记忆层：memory.md / projects / domains / archive
  const core = readCore(expertId)
  const memFile = path.join(root, 'memory.md')
  const memLines = readLines(memFile)
  let section = ''
  let memCount = 0
  const memEntries: Array<{ id: string; text: string; scope: string }> = []
  for (let i = 0; i < memLines.length; i++) {
    const line = memLines[i]
    const h = line.match(/^##\s+(.+)$/)
    if (h) {
      section = h[1].trim()
      continue
    }
    if (!/^\s*-\s+/.test(line)) continue
    const raw = line.replace(/^\s*-\s+/, '').trim()
    if (raw.length < 2) continue
    const status = /confirmed/i.test(section) || /\(confirmed\)/i.test(raw) ? 'confirmed'
      : /pending/i.test(section) || /pending/i.test(raw) ? 'pending'
      : /recent/i.test(section) ? 'pending' : 'pattern'
    const tier = status === 'pending' ? 'HOT' : 'HOT'
    const scopeMatch = raw.match(/for\s+([a-z0-9_\-/]+)/i)
    const scope = scopeMatch ? scopeMatch[1] : 'global'
    const id = `mem:${hashId(raw)}`
    const used = raw.match(/\(used\s+(\d+)x\)/i)
    const n = b.addNode({
      id,
      label: shortLabel(raw.replace(/\s*\((?:used\s+\d+x|confirmed|pending[^)]*)\)/gi, ''), 28),
      group: 'memory',
      entityType: 'MemoryItem',
      tier,
      status,
      scope,
      sourceFile: 'memory.md',
      line: i + 1,
      meta: { content: raw, used: used ? Number(used[1]) : undefined },
    })
    b.addEdge(n.id, b.byId.has(`ns:${scope}`) ? `ns:${scope}` : 'ns:global', 'scoped_to')
    memEntries.push({ id, text: raw, scope })
    memCount++
  }

  const scopedFiles: Array<[string, string, 'HOT' | 'WARM' | 'COLD']> = []
  for (const f of listMd(path.join(root, 'projects'))) scopedFiles.push([`projects/${f}`, `projects/${f.replace(/\.md$/, '')}`, 'WARM'])
  for (const f of listMd(path.join(root, 'domains'))) scopedFiles.push([`domains/${f}`, `domains/${f.replace(/\.md$/, '')}`, 'WARM'])
  for (const f of listMd(path.join(root, 'archive'))) scopedFiles.push([`archive/${f}`, 'archive', 'COLD'])
  for (const [rel, nsName, tier] of scopedFiles) {
    const lines = readLines(path.join(root, rel))
    const nsNode = b.ns(nsName)
    const title = lines.find((l) => /^#\s+/.test(l))?.replace(/^#\s+/, '').trim() || path.basename(rel, '.md')
    const docNode = b.addNode({
      id: `scope:${rel}`,
      label: shortLabel(title, 26),
      group: 'memory',
      entityType: tier === 'COLD' ? 'ArchiveDoc' : 'ScopeDoc',
      tier,
      status: tier === 'COLD' ? 'archived' : 'project',
      scope: nsName,
      sourceFile: rel,
      meta: { desc: tier === 'COLD' ? '归档规则' : '作用域规则' },
    })
    b.addEdge(docNode.id, nsNode.id, 'scoped_to')
    let sub = ''
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      const h = line.match(/^##\s+(.+)$/)
      if (h) { sub = h[1].trim(); continue }
      if (!/^\s*-\s+/.test(line)) continue
      const raw = line.replace(/^\s*-\s+/, '').trim()
      if (raw.length < 2) continue
      const isOverride = /override/i.test(sub)
      const id = `mem:${hashId(rel + ':' + raw)}`
      const n = b.addNode({
        id,
        label: shortLabel(raw.replace(/\s*overrides\s+.*$/i, ''), 28),
        group: 'memory',
        entityType: 'MemoryItem',
        tier,
        status: isOverride ? 'override' : tier === 'COLD' ? 'archived' : 'project',
        scope: nsName,
        sourceFile: rel,
        line: i + 1,
        meta: { content: raw, desc: sub },
      })
      b.addEdge(n.id, nsNode.id, 'scoped_to')
      if (isOverride) {
        for (const parent of memEntries) {
          if (overlap(parent.text, raw) >= 2) b.addEdge(n.id, parent.id, 'overrides')
        }
        if (!memEntries.length) b.addEdge(n.id, 'ns:global', 'overrides')
      }
      memEntries.push({ id, text: raw, scope: nsName })
    }
  }
  // 无记忆条目时，把当前 MoE.md 快照作为记忆层锚点
  if (!memCount && core.trim()) {
    const hash = hashId(core)
    const n = b.addNode({
      id: `snapshot:${hash}`,
      label: 'MoE.md · 当前快照',
      group: 'memory',
      entityType: 'MemorySnapshot',
      tier: 'HOT',
      status: 'confirmed',
      scope: 'global',
      sourceFile: 'MoE.md',
      meta: { content: `${core.length} 字 · 由底层记忆投影生成`, used: core.length },
    })
    b.addEdge(n.id, 'ns:global', 'scoped_to')
    for (const w of b.nodes.filter((x) => x.group === 'material' && x.entityType === 'WikiDoc')) {
      b.addEdge(n.id, w.id, 'derived_from')
    }
  }

  // 经历层：corrections.md / heartbeat-state.md / usage.json / audit.json
  const corrFile = path.join(root, 'corrections.md')
  const corrLines = readLines(corrFile)
  const corrNodes: Array<{ id: string; text: string }> = []
  for (let i = 0; i < corrLines.length; i++) {
    const line = corrLines[i]
    const m = line.match(/^\s*-\s*\[(\d{2}:\d{2})\]\s*(.+)$/)
    if (!m) continue
    const raw = m[2].trim()
    const tail = corrLines.slice(i + 1, i + 6)
    const conf = tail.find((t) => /Confirmed:/i.test(t))?.match(/Confirmed:\s*(.+)/i)?.[1]?.trim() || 'pending (1/3)'
    const ctx = tail.find((t) => /^\s*Context:/i.test(t))?.replace(/^\s*Context:\s*/i, '').trim()
    const type = tail.find((t) => /^\s*Type:/i.test(t))?.replace(/^\s*Type:\s*/i, '').trim()
    const id = `corr:${hashId(m[1] + raw)}`
    const cn = b.addNode({
      id,
      label: shortLabel(raw, 28),
      group: 'experience',
      entityType: 'CorrectionEvent',
      status: conf,
      sourceFile: 'corrections.md',
      line: i + 1,
      meta: { content: raw, at: m[1], type, note: ctx },
    })
    corrNodes.push({ id, text: raw })
    if (ctx) {
      const sid = `ref:${hashId(ctx)}`
      const sn = b.addNode({
        id: sid,
        label: shortLabel(ctx, 26),
        group: 'experience',
        entityType: 'SourceRef',
        sourceFile: 'corrections.md',
        line: i + 1,
        meta: { desc: '纠正上下文出处' },
      })
      b.addEdge(cn.id, sn.id, 'from_source')
    }
    for (const mem of memEntries) {
      if (overlap(mem.text, raw) >= 3) b.addEdge(mem.id, cn.id, 'derived_from')
    }
  }

  const hbLines = readLines(path.join(root, 'heartbeat-state.md'))
  const lastRun = hbLines.find((l) => /^last_heartbeat_started_at:/i.test(l))?.split(':').slice(1).join(':').trim()
  const lastRes = hbLines.find((l) => /^last_heartbeat_result:/i.test(l))?.split(':').slice(1).join(':').trim()
  if (lastRun) {
    const hn = b.addNode({
      id: `hb:${hashId(lastRun)}`,
      label: `HB ${lastRes || 'OK'}`,
      group: 'experience',
      entityType: 'HeartbeatRun',
      status: lastRes || 'HEARTBEAT_OK',
      sourceFile: 'heartbeat-state.md',
      meta: { at: lastRun, action: lastRes || '无变更' },
    })
    b.addEdge(hn.id, 'ns:global', 'reviewed')
  }

  const usage = readJson<Array<{ id?: string; at?: string; outcome?: string; input?: string; retrieved?: string[] }>>(
    path.join(root, 'governance', 'usage.json'),
    []
  )
  for (const u of (Array.isArray(usage) ? usage : []).slice(-12)) {
    const label = shortLabel(u.input || u.outcome || 'usage', 26)
    if (!label) continue
    const un = b.addNode({
      id: `use:${hashId((u.id || '') + (u.at || '') + label)}`,
      label,
      group: 'experience',
      entityType: 'UsageEvent',
      status: u.outcome || 'unknown',
      meta: { at: u.at, content: u.input },
    })
    for (const r of u.retrieved || []) {
      const target = b.byId.get(`wiki:${r}`) || b.byId.get(`note:${r}`)
      if (target) b.addEdge(un.id, target.id, 'affected')
    }
  }

  const audit = readJson<Array<{ id?: string; at?: string; actor?: string; action?: string; detail?: string }>>(
    path.join(root, 'governance', 'audit.json'),
    []
  )
  const auditMap = new Map<string, { count: number; at?: string; detail?: string; actor?: string }>()
  for (const a of (Array.isArray(audit) ? audit : []).slice(-60)) {
    if (!a.action) continue
    const cur = auditMap.get(a.action) || { count: 0 }
    cur.count++
    cur.at = a.at || cur.at
    cur.detail = a.detail || cur.detail
    cur.actor = a.actor || cur.actor
    auditMap.set(a.action, cur)
  }
  for (const [action, info] of auditMap) {
    b.addNode({
      id: `audit:${hashId(action)}`,
      label: shortLabel(action, 26),
      group: 'experience',
      entityType: 'AuditEvent',
      status: info.actor || 'auto',
      meta: { used: info.count, at: info.at, content: info.detail },
    })
  }

  return { nodes: b.nodes, edges: b.edges, reason: 'live' }
}

function graphHash(nodes: ErmNode[], edges: ErmEdge[]): string {
  const seed = nodes.map((n) => `${n.id}:${n.group}:${n.label}`).sort().join('|') + '#' +
    edges.map((e) => `${e.source}>${e.target}:${e.kind}`).sort().join('|')
  return hashId(seed)
}

function snapDir(expertId: string): string {
  return path.join(getExpertDir(expertId), 'governance', 'snapshots')
}

function indexFile(expertId: string): string {
  return path.join(snapDir(expertId), 'index.json')
}

export function listExpertMindSnapshots(expertId: string): MindSnapshotSummary[] {
  return readJson<MindSnapshotSummary[]>(indexFile(expertId), [])
}

export function readExpertMindSnapshot(expertId: string, version?: number): MindGraphSnapshot | null {
  const list = listExpertMindSnapshots(expertId)
  const pick = version == null ? list[list.length - 1] : list.find((x) => x.version === version)
  if (!pick) return null
  return readJson<MindGraphSnapshot | null>(path.join(snapDir(expertId), `v${pick.version}.json`), null)
}

/** 投影当前专家目录为图谱；内容变化时自动保存一版快照（快照即完整图谱） */
export function ensureExpertMindSnapshot(expertId: string, reason = 'live'): MindGraphSnapshot {
  if (!fs.existsSync(getExpertDir(expertId))) {
    return {
      expertId,
      version: 0,
      generatedAt: new Date().toISOString(),
      reason: 'missing',
      graphHash: '',
      nodes: [],
      edges: [],
      stats: { material: 0, memory: 0, experience: 0, nodes: 0, edges: 0 },
    }
  }
  const { nodes, edges, reason: src } = buildGraph(expertId)
  const hash = graphHash(nodes, edges)
  const list = listExpertMindSnapshots(expertId)
  const last = list[list.length - 1]
  if (last && last.graphHash === hash) {
    const existing = readExpertMindSnapshot(expertId, last.version)
    if (existing) return existing
  }
  const version = (last?.version || 0) + 1
  const generatedAt = new Date().toISOString()
  const snap: MindGraphSnapshot = {
    expertId,
    version,
    generatedAt,
    reason: reason === 'live' ? src : reason,
    graphHash: hash,
    nodes,
    edges,
    stats: {
      material: nodes.filter((n) => n.group === 'material').length,
      memory: nodes.filter((n) => n.group === 'memory').length,
      experience: nodes.filter((n) => n.group === 'experience').length,
      nodes: nodes.length,
      edges: edges.length,
    },
  }
  fs.mkdirSync(snapDir(expertId), { recursive: true })
  writeJson(path.join(snapDir(expertId), `v${version}.json`), snap)
  const summary: MindSnapshotSummary = {
    version,
    generatedAt,
    reason: snap.reason,
    graphHash: hash,
    nodes: nodes.length,
    edges: edges.length,
  }
  writeJson(indexFile(expertId), [...list, summary].slice(-40))
  return snap
}
