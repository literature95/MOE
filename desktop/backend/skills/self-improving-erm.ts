// self-improving 技能 · ERM 实体关系只读投影（绝不写任何文件）
// 数据优先级：显式 dir（审计指定目录）> 默认 ~/self-improving/（真实存在则解析）> 内置示例 ERM 投影（demo）。
import fs from 'fs'
import os from 'os'
import path from 'path'
import { loadAllSkills } from './manager'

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

function hashId(text: string): string {
  let h = 2166136261
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return (h >>> 0).toString(16).slice(0, 8)
}

function shortLabel(text: string, max = 24): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (clean.length <= max) return clean
  const colon = clean.split(/[:：]/)[0].trim()
  if (colon.length >= 2 && colon.length <= max) return colon
  return clean.slice(0, max - 1) + '…'
}

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'overrides', 'override', 'global', 'projects', 'domains',
  'use', 'using', 'yes', 'not', 'prefer', 'always', 'instead', 'over', 'only', 'this', 'that',
  '的', '使用', '项目', '全局', '优先', '覆盖',
])

function tokensOf(text: string): string[] {
  const out = new Set<string>()
  for (const w of text.toLowerCase().split(/[^a-z0-9一-龥]+/)) {
    if (w.length >= 3 && !STOP_WORDS.has(w) && !/^\d+$/.test(w)) out.add(w)
  }
  const cjk = text.replace(/[^一-龥]/g, '')
  for (let i = 0; i + 2 <= cjk.length; i++) {
    const bg = cjk.slice(i, i + 2)
    if (!STOP_WORDS.has(bg)) out.add(bg)
  }
  return [...out]
}

function overlapScore(a: string, b: string): number {
  const ta = new Set(tokensOf(a))
  if (!ta.size) return 0
  let score = 0
  for (const t of tokensOf(b)) if (ta.has(t)) score += t.length >= 4 ? 2 : 1
  return score
}

function readSafeLines(file: string): string[] {
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile() || stat.size > 1024 * 1024) return []
    return fs.readFileSync(file, 'utf8').split(/\r?\n/)
  } catch {
    return []
  }
}

function listMdFiles(root: string, sub: string, max = 60): Array<{ abs: string; rel: string; name: string }> {
  const dir = path.join(root, sub)
  try {
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return []
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isFile() && d.name.endsWith('.md') && !d.name.startsWith('.'))
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, max)
      .map((d) => ({ abs: path.join(dir, d.name), rel: sub ? `${sub}/${d.name}` : d.name, name: d.name.replace(/\.md$/, '') }))
  } catch {
    return []
  }
}

class ErmBuilder {
  nodes: ErmNode[] = []
  edges: ErmEdge[] = []
  byId = new Map<string, ErmNode>()
  private edgeKeys = new Set<string>()

  addNode(n: Omit<ErmNode, 'deg'> & { deg?: number }): ErmNode {
    const prev = this.byId.get(n.id)
    if (prev) return prev
    const node: ErmNode = { ...n, deg: n.deg ?? 0 }
    this.nodes.push(node)
    this.byId.set(node.id, node)
    return node
  }

  addEdge(source: string, target: string, kind: string): void {
    if (source === target || !this.byId.has(source) || !this.byId.has(target)) return
    const k = `${source}|${target}|${kind}`
    if (this.edgeKeys.has(k)) return
    this.edgeKeys.add(k)
    this.edges.push({ source, target, kind })
  }

  ensureNamespace(scopeName: string): ErmNode {
    const clean = scopeName.replace(/^\.?\//, '').replace(/\/+$/, '').trim() || 'global'
    const id = `ns:${clean}`
    const existing = this.byId.get(id)
    if (existing) return existing
    const nsKind = clean === 'global' ? 'global' : clean === 'archive' ? 'archive' : clean.startsWith('domains/') ? 'domain' : clean.startsWith('projects/') ? 'project' : 'global'
    const desc =
      nsKind === 'global'
        ? '全局命名空间，所有项目继承'
        : nsKind === 'domain'
          ? '领域模式命名空间（WARM，按需加载）'
          : nsKind === 'project'
            ? '项目专属命名空间（WARM，继承全局/领域规则）'
            : '归档区（COLD 只读归档）'
    const node = this.addNode({
      id,
      label: clean,
      group: 'namespace',
      entityType: 'Namespace',
      tier: null,
      status: null,
      scope: nsKind,
      meta: { desc },
    })
    if (clean !== 'global') {
      const parentScope = clean === 'archive' ? 'global' : 'global'
      const parent = this.ensureNamespace(parentScope)
      this.addEdge(node.id, parent.id, 'inherited')
    }
    return node
  }
}

function inferSourceKind(context: string): string {
  const s = context.toLowerCase()
  if (/telegram|chat|response|消息|对话|聊天/.test(s)) return 'chat'
  if (/database|discussion|讨论|讨论/.test(s)) return 'discussion'
  if (/edit|file|file edit|ts|tsx|文件|代码/.test(s)) return 'edit'
  return 'context'
}

function buildLive(rootDir: string): SelfImprovingErmSnapshot {
  const b = new ErmBuilder()
  b.ensureNamespace('global')
  b.ensureNamespace('archive')
  let heartbeat: SelfImprovingErmSnapshot['heartbeat'] = null

  // 1. memory.md (HOT)
  const memLines = readSafeLines(path.join(rootDir, 'memory.md'))
  let hotSection: 'confirmed' | 'pattern' | 'pending' = 'confirmed'
  memLines.forEach((raw, idx) => {
    const line = raw.trim()
    if (line.startsWith('## ')) {
      const h = line.toLowerCase()
      if (h.includes('confirmed')) hotSection = 'confirmed'
      else if (h.includes('pattern')) hotSection = 'pattern'
      else if (h.includes('recent')) hotSection = 'pending'
      else hotSection = 'pattern'
      return
    }
    if (!line.startsWith('- ') || line.startsWith('<!--')) return
    const body = line.slice(2).trim()
    if (!body || body.startsWith('<!--') || body.startsWith('(no ')) return
    const usedM = body.match(/\(used\s+(\d+)x\)/i)
    const pendingM = body.match(/(\d+)\s*\/\s*3/)
    const clean = body.replace(/\s*\((?:used\s+\d+x|confirmed[^)]*|corrected[^)]*)\)/gi, '').trim()
    const id = 'm:' + hashId(`${hotSection}:${clean}`)
    const group: ErmGroup = hotSection === 'confirmed' ? 'confirmed' : hotSection === 'pattern' ? 'pattern' : 'pending'
    const status = hotSection === 'confirmed' ? 'confirmed' : hotSection === 'pattern' ? 'pattern' : `pending ${pendingM ? pendingM[1] : 1}/3`
    const scopeM = clean.match(/(projects\/[\w.-]+|domains\/[\w.-]+)/)
    const scope = scopeM ? scopeM[1] : 'global'
    const ns = b.ensureNamespace(scope)
    const node = b.addNode({
      id,
      label: shortLabel(clean),
      group,
      entityType: 'MemoryItem',
      tier: 'HOT',
      status,
      scope,
      sourceFile: 'memory.md',
      line: idx + 1,
      meta: { content: clean, used: usedM ? Number(usedM[1]) : 0 },
    })
    b.addEdge(node.id, ns.id, 'scoped_to')
  })

  // 2. corrections.md -> CorrectionEvent + SourceRef + derived_from
  const corrLines = readSafeLines(path.join(rootDir, 'corrections.md'))
  let curDate = ''
  const corrections: ErmNode[] = []
  let curCorr: ErmNode | null = null
  corrLines.forEach((raw, idx) => {
    const dm = raw.trim().match(/^##\s+(\d{4}-\d{2}-\d{2})/)
    if (dm) {
      curDate = dm[1]
      curCorr = null
      return
    }
    const im = raw.trim().match(/^-\s+\[(\d{1,2}:\d{2})\]\s+(.+)$/)
    if (im) {
      const text = im[2].trim()
      const id = 'c:' + hashId(`${curDate}:${im[1]}:${text}`)
      curCorr = b.addNode({
        id,
        label: shortLabel(text, 22),
        group: 'event',
        entityType: 'CorrectionEvent',
        tier: null,
        status: 'pending 1/3',
        scope: 'global',
        sourceFile: 'corrections.md',
        line: idx + 1,
        meta: { content: text, at: curDate ? `${curDate} ${im[1]}` : im[1], type: 'general' },
      })
      corrections.push(curCorr)
      return
    }
    if (curCorr) {
      const t = raw.trim()
      const typeM = t.match(/^Type:\s*(.+)$/i)
      const ctxM = t.match(/^Context:\s*(.+)$/i)
      const confM = t.match(/^Confirmed:\s*(.+)$/i)
      if (typeM) curCorr.meta.type = typeM[1].trim()
      if (ctxM) {
        const ctx = ctxM[1].trim()
        const srcId = 's:' + hashId(ctx)
        b.addNode({
          id: srcId,
          label: shortLabel(ctx, 20),
          group: 'event',
          entityType: 'SourceRef',
          tier: null,
          status: null,
          scope: null,
          meta: { kind: inferSourceKind(ctx), content: ctx },
        })
        b.addEdge(curCorr.id, srcId, 'from_source')
      }
      if (confM) {
        const v = confM[1]
        const pm = v.match(/(\d+)\s*\/\s*3/)
        curCorr.status = /pending/i.test(v) ? `pending ${pm ? pm[1] : 1}/3` : /no/i.test(v) ? 'rejected' : 'confirmed'
      }
    }
  })

  // derived_from：HOT 记忆条目与纠正事件按文本/作用域匹配
  const hotItems = b.nodes.filter((n) => n.entityType === 'MemoryItem' && n.tier === 'HOT')
  for (const m of hotItems) {
    let best: ErmNode | null = null
    let bestScore = 0
    for (const c of corrections) {
      const score = overlapScore(`${m.meta.content || m.label}`, `${c.meta.content || c.label}`) + (c.status?.startsWith('pending') && m.group === 'pending' ? 3 : 0)
      if (score > bestScore) {
        bestScore = score
        best = c
      }
    }
    if (best && (bestScore >= 2 || m.group === 'pending')) {
      b.addEdge(m.id, best.id, 'derived_from')
      if (best.status?.startsWith('pending') && m.group === 'pending') {
        m.status = best.status
        if (best.scope && best.scope !== 'global') m.scope = best.scope
        m.meta.at = best.meta.at
      }
    }
  }

  // 3. projects/*.md & domains/*.md (WARM)
  const warmFiles = [...listMdFiles(rootDir, 'projects'), ...listMdFiles(rootDir, 'domains')]
  for (const f of warmFiles) {
    const scopeName = f.rel.replace(/\.md$/, '')
    const ns = b.ensureNamespace(scopeName)
    const lines = readSafeLines(f.abs)
    let explicitInherits = false
    let section = 'Patterns'
    const scopeItems: ErmNode[] = []
    lines.forEach((raw, idx) => {
      const t = raw.trim()
      if (t.startsWith('## ')) {
        section = t.slice(3).trim()
        return
      }
      const inh = t.match(/^(?:-\s*)?Inherits:\s*(.+)$/i)
      if (inh) {
        explicitInherits = true
        for (const part of inh[1].split(',')) {
          const pScope = part.trim()
          if (!pScope) continue
          const pNs = b.ensureNamespace(pScope === 'global' ? 'global' : pScope)
          b.addEdge(ns.id, pNs.id, 'inherited')
        }
        return
      }
      if (!t.startsWith('- ') || t.startsWith('<!--')) return
      const body = t.slice(2).trim()
      if (!body || body.startsWith('<!--')) return
      if (/^history$/i.test(section)) {
        ns.meta.note = `${ns.meta.note ? ns.meta.note + '；' : ''}${body}`
        return
      }
      const isOverride = /override/i.test(section)
      const id = 'm:' + hashId(`${scopeName}:${cleanBullet(body)}`)
      const node = b.addNode({
        id,
        label: shortLabel(cleanBullet(body)),
        group: 'warm',
        entityType: 'MemoryItem',
        tier: 'WARM',
        status: isOverride ? 'override' : scopeName.startsWith('projects/') ? 'project' : 'domain',
        scope: scopeName,
        sourceFile: f.rel,
        line: idx + 1,
        meta: { content: cleanBullet(body), used: 0 },
      })
      scopeItems.push(node)
      b.addEdge(node.id, ns.id, 'scoped_to')
    })
    if (!explicitInherits) {
      const parentScope = scopeName.startsWith('projects/') && b.byId.has('ns:domains/code') ? 'domains/code' : 'global'
      b.addEdge(ns.id, b.ensureNamespace(parentScope).id, 'inherited')
    }
  }

  // overrides：override 条目覆盖父作用域/全局规则（冲突解析投影）
  const overrideItems = b.nodes.filter((n) => n.entityType === 'MemoryItem' && n.status === 'override')
  const nonOverrideItems = b.nodes.filter((n) => n.entityType === 'MemoryItem' && n.status !== 'override' && n.tier !== 'COLD')
  for (const ov of overrideItems) {
    let best: ErmNode | null = null
    let bestScore = 0
    for (const cand of nonOverrideItems) {
      const score = overlapScore(`${ov.meta.content || ov.label}`, `${cand.meta.content || cand.label}`)
      if (score > bestScore) {
        bestScore = score
        best = cand
      }
    }
    if (best && bestScore >= 1) b.addEdge(ov.id, best.id, 'overrides')
  }

  // 4. archive/*.md (COLD)
  const coldFiles = listMdFiles(rootDir, 'archive')
  for (const f of coldFiles) {
    const lines = readSafeLines(f.abs)
    let curScope = 'archive'
    lines.forEach((raw, idx) => {
      const t = raw.trim()
      if (t.startsWith('# ')) {
        const pm = t.match(/(projects\/[\w.-]+)/)
        curScope = pm ? pm[1] : 'archive'
        return
      }
      if (!t.startsWith('- ') || t.startsWith('<!--')) return
      const body = cleanBullet(t.slice(2))
      if (!body || body.startsWith('<!--')) return
      const pm = body.match(/(projects\/[\w.-]+)/)
      const scope = pm ? pm[1] : curScope
      const ns = b.ensureNamespace(scope)
      const id = 'a:' + hashId(`${f.rel}:${body}`)
      const node = b.addNode({
        id,
        label: shortLabel(body),
        group: 'cold',
        entityType: 'MemoryItem',
        tier: 'COLD',
        status: 'archived',
        scope,
        sourceFile: f.rel,
        line: idx + 1,
        meta: { content: body, used: 0 },
      })
      b.addEdge(node.id, ns.id, 'scoped_to')
      // replaced_by：归档条目与现存 HOT 条目关键词重叠较高时标替代关系
      let best: ErmNode | null = null
      let bestScore = 0
      for (const cand of hotItems) {
        const sc = overlapScore(`${body}`, `${cand.meta.content || cand.label}`)
        if (sc > bestScore) {
          bestScore = sc
          best = cand
        }
      }
      if (best && bestScore >= 4) b.addEdge(node.id, best.id, 'replaced_by')
    })
  }

  // 5. heartbeat-state.md -> HeartbeatRun
  const hbLines = readSafeLines(path.join(rootDir, 'heartbeat-state.md'))
  if (hbLines.length) {
    const kv: Record<string, string> = {}
    const actions: string[] = []
    let inActions = false
    for (const raw of hbLines) {
      const t = raw.trim()
      if (t.startsWith('## ')) {
        inActions = /^##\s+Last actions/i.test(t)
        continue
      }
      const m = t.match(/^([a-z_]+):\s*(.+)$/i)
      if (m) {
        kv[m[1]] = m[2].trim()
        inActions = false
        continue
      }
      if (inActions && t.startsWith('- ')) actions.push(t.slice(2).trim())
    }
    const at = kv.last_reviewed_change_at || kv.last_heartbeat_started_at || 'never'
    const result = kv.last_heartbeat_result || 'never'
    if (at !== 'never' || result !== 'never' || actions.some((a) => a !== 'none yet')) {
      const hbId = 'h:' + hashId(at + result)
      const actText = actions.filter((a) => a !== 'none yet').join('；') || '无变更'
      const hbNode = b.addNode({
        id: hbId,
        label: `HB ${at.slice(5, 10)} ${result === 'HEARTBEAT_OK' ? 'OK' : 'reviewed'}`,
        group: 'event',
        entityType: 'HeartbeatRun',
        tier: null,
        status: result === 'HEARTBEAT_OK' ? 'HEARTBEAT_OK' : 'reviewed',
        scope: null,
        sourceFile: 'heartbeat-state.md',
        meta: { at, action: actText },
      })
      b.addEdge(hbNode.id, b.ensureNamespace('global').id, 'reviewed')
      if (/merge|compact|合并|归档|archive/i.test(actText)) {
        for (const m of hotItems.slice(0, 3)) b.addEdge(hbNode.id, m.id, 'affected')
      }
      heartbeat = { lastRunAt: at, lastResult: result }
    }
  }

  return finalizeSnapshot(b, 'live', rootDir, heartbeat)
}

function cleanBullet(s: string): string {
  return s.replace(/\s*\(used\s+\d+x\)/gi, '').trim()
}

function finalizeSnapshot(
  b: ErmBuilder,
  source: 'live' | 'demo',
  rootDir: string,
  heartbeat: SelfImprovingErmSnapshot['heartbeat']
): SelfImprovingErmSnapshot {
  let skillDir: string | null = null
  let skillInstalled = false
  try {
    const s = loadAllSkills().find((x) => x.name.toLowerCase().includes('self-improving') || x.sourceDir?.includes('self-improving'))
    if (s) {
      skillDir = s.sourceDir || null
      skillInstalled = true
    }
  } catch {
    /* 忽略技能查找异常 */
  }

  const degMap = new Map<string, number>()
  for (const e of b.edges) {
    degMap.set(e.source, (degMap.get(e.source) || 0) + 1)
    degMap.set(e.target, (degMap.get(e.target) || 0) + 1)
  }
  for (const n of b.nodes) {
    n.deg = degMap.get(n.id) || 0
  }

  const stats = {
    hot: b.nodes.filter((n) => n.tier === 'HOT').length,
    warm: b.nodes.filter((n) => n.tier === 'WARM').length,
    cold: b.nodes.filter((n) => n.tier === 'COLD').length,
    pending: b.nodes.filter((n) => n.entityType === 'MemoryItem' && n.status?.startsWith('pending')).length,
    namespaces: b.nodes.filter((n) => n.entityType === 'Namespace').length,
    events: b.nodes.filter((n) => n.entityType !== 'MemoryItem' && n.entityType !== 'Namespace').length,
    nodes: b.nodes.length,
    edges: b.edges.length,
  }
  return {
    source,
    rootDir,
    skillDir,
    skillInstalled,
    generatedAt: new Date().toISOString(),
    heartbeat,
    stats,
    nodes: b.nodes,
    edges: b.edges,
  }
}

/** 与 self.html 对应的内置示例 ERM（本机尚未初始化 ~/self-improving/ 时用于展示关系结构） */
function buildDemo(rootDir: string): SelfImprovingErmSnapshot {
  const b = new ErmBuilder()
  // [id, label, group, entityType, tier, status, scope, meta, sourceFile]
  const raw: Array<[string, string, ErmGroup, ErmEntityType, 'HOT' | 'WARM' | 'COLD' | null, string | null, string | null, ErmNodeMeta, string]> = [
    ['ns-global', 'global', 'namespace', 'Namespace', null, null, 'global', { desc: '全局命名空间，所有项目继承' }, 'index.md'],
    ['ns-code', 'domains/code', 'namespace', 'Namespace', null, null, 'domain', { desc: '代码领域模式' }, 'domains/code.md'],
    ['ns-comms', 'domains/comms', 'namespace', 'Namespace', null, null, 'domain', { desc: '沟通领域模式' }, 'domains/comms.md'],
    ['ns-myapp', 'projects/my-app', 'namespace', 'Namespace', null, null, 'project', { desc: '当前项目 my-app' }, 'projects/my-app.md'],
    ['ns-oldapp', 'projects/old-app', 'namespace', 'Namespace', null, null, 'project', { desc: '旧项目 old-app（已完成）' }, 'projects/old-app.md'],
    ['ns-archive', 'archive', 'namespace', 'Namespace', null, null, 'archive', { desc: '归档区' }, 'archive/'],
    ['m1', 'bullets over prose', 'confirmed', 'MemoryItem', 'HOT', 'confirmed', 'global', { used: 12, content: '偏好 bullet points 而非长段落' }, 'memory.md'],
    ['m2', 'direct tone, no hedging', 'confirmed', 'MemoryItem', 'HOT', 'confirmed', 'global', { used: 9, content: '直接表达，不绕弯' }, 'memory.md'],
    ['m3', 'TypeScript strict mode', 'confirmed', 'MemoryItem', 'HOT', 'confirmed', 'domains/code', { used: 14, content: '始终使用 TypeScript strict mode' }, 'memory.md'],
    ['m4', 'pnpm over npm', 'confirmed', 'MemoryItem', 'HOT', 'confirmed', 'domains/code', { used: 8, content: '优先 pnpm' }, 'memory.md'],
    ['m17', 'no semicolons', 'confirmed', 'MemoryItem', 'HOT', 'confirmed', 'global', { used: 5, content: '全局不使用分号' }, 'memory.md'],
    ['m6', "'looks good' = approval", 'pattern', 'MemoryItem', 'HOT', 'pattern', 'global', { used: 15, content: '"looks good" 表示同意继续' }, 'memory.md'],
    ['m7', 'single emoji = ack', 'pattern', 'MemoryItem', 'HOT', 'pattern', 'global', { used: 8, content: '单个 emoji 表示已知晓' }, 'memory.md'],
    ['m13', 'prefer SQLite for MVPs', 'pending', 'MemoryItem', 'HOT', 'pending 1/3', 'domains/code', { used: 1, content: 'MVP 用 SQLite 而非 Postgres' }, 'memory.md'],
    ['m14', '2-space indentation', 'pending', 'MemoryItem', 'HOT', 'pending 1/3', 'domains/code', { used: 1, content: '使用 2 空格缩进' }, 'memory.md'],
    ['m15', "no 'Great question!'", 'pending', 'MemoryItem', 'HOT', 'pending 3/3', 'global', { used: 3, content: "不要用 'Great question!' 开头" }, 'memory.md'],
    ['m8', 'Use Tailwind', 'warm', 'MemoryItem', 'WARM', 'project', 'projects/my-app', { used: 4, content: '项目使用 Tailwind' }, 'projects/my-app.md'],
    ['m9', 'No Prettier, eslint only', 'warm', 'MemoryItem', 'WARM', 'project', 'projects/my-app', { used: 3, content: '只用 eslint，不用 Prettier' }, 'projects/my-app.md'],
    ['m10', 'Deploy via GitLab CI', 'warm', 'MemoryItem', 'WARM', 'project', 'projects/my-app', { used: 3, content: '通过 GitLab CI 部署' }, 'projects/my-app.md'],
    ['m11', 'semicolons: yes', 'warm', 'MemoryItem', 'WARM', 'override', 'projects/my-app', { used: 2, content: '项目使用分号（覆盖全局 no-semi）' }, 'projects/my-app.md'],
    ['m12', 'Marcus emails: BLUF ≤5', 'warm', 'MemoryItem', 'WARM', 'domain', 'domains/comms', { used: 5, content: '给 Marcus 的邮件：要点≤5，无术语，BLUF，上午发送' }, 'domains/comms.md'],
    ['a1', 'formal tone (reversed)', 'cold', 'MemoryItem', 'COLD', 'archived', 'archive', { used: 0, content: '正式语气（已反转，归档）' }, 'archive/reversed.md'],
    ['a2', 'Vue 2 patterns', 'cold', 'MemoryItem', 'COLD', 'archived', 'projects/old-app', { used: 0, content: 'Vue 2 模式（项目已结束）' }, 'archive/old-app.md'],
    ['c1', 'verbose → bullet summary', 'event', 'CorrectionEvent', null, 'confirmed', 'global', { at: '2026-02-15 14:32', type: 'communication', content: 'Changed verbose explanation → bullet summary' }, 'corrections.md'],
    ['c2', 'SQLite not Postgres', 'event', 'CorrectionEvent', null, 'confirmed', 'domains/code', { at: '2026-02-14 09:15', type: 'technical', content: 'Use SQLite not Postgres for MVP' }, 'corrections.md'],
    ['c3', '2-space indentation', 'event', 'CorrectionEvent', null, 'pending 1/3', 'domains/code', { at: '2026-02-18 09:00', type: 'technical', content: 'Use 2-space indentation' }, 'corrections.md'],
    ['c4', "no 'Great question!'", 'event', 'CorrectionEvent', null, 'pending 3/3', 'global', { at: '2026-02-19 16:15', type: 'communication', content: "不要用 'Great question!' 开头" }, 'corrections.md'],
    ['s1', 'Telegram response', 'event', 'SourceRef', null, null, null, { kind: 'chat' }, 'corrections.md'],
    ['s2', 'database discussion', 'event', 'SourceRef', null, null, null, { kind: 'discussion' }, 'corrections.md'],
    ['s3', 'TypeScript file edit', 'event', 'SourceRef', null, null, null, { kind: 'edit' }, 'corrections.md'],
    ['s4', 'Chat response', 'event', 'SourceRef', null, null, null, { kind: 'chat' }, 'corrections.md'],
    ['h1', 'HB 02-15 OK', 'event', 'HeartbeatRun', null, 'HEARTBEAT_OK', null, { at: '2026-02-15 08:00', action: '无变更' }, 'heartbeat-state.md'],
    ['h2', 'HB 03-01 compacted', 'event', 'HeartbeatRun', null, 'reviewed', null, { at: '2026-03-01 08:00', action: '合并 3 条重复 → 2 条' }, 'heartbeat-state.md'],
    ['k1', 'Proactivity consent', 'event', 'ConsentRecord', null, 'not_asked', null, { note: '尚未询问用户是否安装 Proactivity' }, 'heartbeat-state.md'],
    ['i1', 'Proactivity install', 'event', 'InstallRequest', null, 'awaiting_consent', null, { note: '等待用户确认' }, 'heartbeat-state.md'],
  ]
  for (const r of raw) {
    b.addNode({ id: r[0], label: r[1], group: r[2], entityType: r[3], tier: r[4], status: r[5], scope: r[6], meta: r[7], sourceFile: r[8] })
  }
  const links: Array<[string, string, string]> = [
    ['ns-code', 'ns-global', 'inherited'],
    ['ns-comms', 'ns-global', 'inherited'],
    ['ns-myapp', 'ns-code', 'inherited'],
    ['ns-oldapp', 'ns-code', 'inherited'],
    ['ns-archive', 'ns-global', 'inherited'],
    ['m1', 'ns-global', 'scoped_to'], ['m2', 'ns-global', 'scoped_to'], ['m17', 'ns-global', 'scoped_to'],
    ['m6', 'ns-global', 'scoped_to'], ['m7', 'ns-global', 'scoped_to'], ['m15', 'ns-global', 'scoped_to'],
    ['m3', 'ns-code', 'scoped_to'], ['m4', 'ns-code', 'scoped_to'], ['m13', 'ns-code', 'scoped_to'], ['m14', 'ns-code', 'scoped_to'],
    ['m8', 'ns-myapp', 'scoped_to'], ['m9', 'ns-myapp', 'scoped_to'], ['m10', 'ns-myapp', 'scoped_to'], ['m11', 'ns-myapp', 'scoped_to'],
    ['m12', 'ns-comms', 'scoped_to'], ['a1', 'ns-archive', 'scoped_to'], ['a2', 'ns-oldapp', 'scoped_to'],
    ['m1', 'c1', 'derived_from'], ['m13', 'c2', 'derived_from'], ['m14', 'c3', 'derived_from'], ['m15', 'c4', 'derived_from'],
    ['c1', 's1', 'from_source'], ['c2', 's2', 'from_source'], ['c3', 's3', 'from_source'], ['c4', 's4', 'from_source'],
    ['m11', 'm17', 'overrides'],
    ['h2', 'm1', 'affected'], ['h1', 'ns-global', 'reviewed'], ['h2', 'ns-global', 'reviewed'],
    ['i1', 'k1', 'requires_consent'],
    ['a1', 'm2', 'replaced_by'],
    ['m6', 'm7', 'related'], ['m8', 'm9', 'related'], ['m8', 'm10', 'related'], ['m9', 'm10', 'related'],
    ['m13', 'm14', 'related'], ['m13', 'm3', 'related'], ['m14', 'm4', 'related'], ['m1', 'm15', 'related'], ['m3', 'm4', 'related'],
  ]
  for (const [s, t, k] of links) b.addEdge(s, t, k)
  return finalizeSnapshot(b, 'demo', rootDir, { lastRunAt: '2026-03-01 08:00', lastResult: 'reviewed' })
}

/** 构建 self-improving ERM 只读快照。只读取 .md 文件，绝不创建或修改任何文件。 */
export function buildSelfImprovingErm(opts?: { dir?: string }): SelfImprovingErmSnapshot {
  const defaultRoot = path.join(os.homedir(), 'self-improving')
  const custom = opts?.dir?.trim()
  const rootDir = custom ? path.resolve(custom) : defaultRoot
  if (custom) {
    if (!fs.existsSync(rootDir) || !fs.statSync(rootDir).isDirectory()) {
      throw new Error(`审计目录不存在或不是文件夹：${rootDir}`)
    }
  }
  if (fs.existsSync(rootDir) && fs.statSync(rootDir).isDirectory()) {
    const hasAny = ['memory.md', 'corrections.md', 'heartbeat-state.md', 'projects', 'domains', 'archive'].some((f) =>
      fs.existsSync(path.join(rootDir, f))
    )
    if (hasAny) return buildLive(rootDir)
    if (custom) throw new Error('该目录下没有找到 self-improving 记忆文件（memory.md / corrections.md / projects / domains 等）')
  }
  return buildDemo(rootDir)
}
