// ERM 索引演化引擎：KeyStore + 正确性门控 + 选择性归因 + 渐进演化
// 铁律：只维护检索入口 index.json，绝不修改 sources/ notes/ wiki/ CLAUDE.md 任何正文。
//   KeyStore      协作层笔记 + 编译知识页（以 vault 相对路径 doc.path 为唯一键）→ 检索键 + 权重/命中/对错计数
//   正确性门控    新检索键须出现在标题或至少 2 份文档中；权重只按明确结果（success/fail/corrected）调整
//   选择性归因    优先按运行时实际注入的检索条目列表（retrieved）精确归因，只调这些条目的权重；
//                 未提供 retrieved 的旧调用方才退回文本键匹配（最多前 3 个）
//   渐进演化      无命中的条目权重缓慢衰减；已删除文档的条目移除（遗忘传播到索引）；版本 +1
import path from 'path'
import { readJson, writeJson } from '../store/io'
import { getExpertDir, listKnowledgeDocs, readCore, type ExpertKnowledgeDoc } from './wiki'
import { appendExpertAudit } from './governance'

export interface ExpertIndexEntry {
  /** 条目键 = 知识文档 vault 相对路径，如 notes/lessons.md 或 wiki/concepts/人物塑造.md */
  slug: string
  layer: 'notes' | 'wiki'
  title: string
  keys: string[]
  weight: number
  hits: number
  correct: number
  wrong: number
  createdAt: string
  updatedAt: string
  lastUsedAt?: string
}

export interface ExpertIndex {
  version: number
  updatedAt: string
  entries: Record<string, ExpertIndexEntry>
}

export interface ExpertIndexEvolutionResult {
  entries: number
  added: number
  removed: number
  decayed: number
  keysAdded: number
  keysDropped: number
  updatedAt: string
}

export interface ExpertWikiHit {
  slug: string
  path: string
  layer: 'notes' | 'wiki'
  reviewRequired: boolean
  title: string
  body: string
  score: number
  matchedKeys: string[]
}

export interface ExpertUsageSignal {
  input: string
  output: string
  outcome: 'success' | 'fail' | 'corrected' | 'unknown'
  feedback?: string
  /** 运行时实际检索并注入的条目（doc.path 列表）；显式传入（含空数组）时不做文本猜测 */
  retrieved?: string[]
}

const MAX_KEYS_PER_ENTRY = 12
const MIN_WEIGHT = 0.2
const MAX_WEIGHT = 5
const DECAY = 0.05

function indexFile(id: string): string {
  return path.join(getExpertDir(id), 'index.json')
}

function readRawIndex(id: string): ExpertIndex {
  const raw = readJson<ExpertIndex | null>(indexFile(id), null)
  if (!raw || typeof raw !== 'object' || !raw.entries || typeof raw.entries !== 'object') {
    return { version: 0, updatedAt: '', entries: {} }
  }
  return raw
}

export function readExpertIndex(id: string): ExpertIndex {
  const raw = readRawIndex(id)
  const keys = Object.keys(raw.entries)
  // 旧版 KeyStore 以裸 slug（如「冲突驱动剧情」）为键，与四层布局的 doc.path 键不兼容：自动重建一次
  if (keys.length && keys.some((k) => !k.startsWith('notes/') && !k.startsWith('wiki/'))) {
    evolveExpertIndex(id, { decay: 0, audit: false })
    return readRawIndex(id)
  }
  return raw
}

export function writeExpertIndex(id: string, index: ExpertIndex): void {
  writeJson(indexFile(id), index)
}

/** 从标题/小节标题/加粗/行内代码/引号术语提取检索键 */
export function extractKeys(title: string, body: string): string[] {
  const keys: string[] = []
  const push = (raw: string): void => {
    const t = String(raw || '')
      .replace(/^[-*#>\d.\s]+/, '')
      .trim()
      .slice(0, 24)
    if (t.length < 2) return
    if (keys.some((k) => k.toLowerCase() === t.toLowerCase())) return
    if (keys.length < MAX_KEYS_PER_ENTRY) keys.push(t)
  }
  push(title)
  for (const m of String(body || '').matchAll(/^#{2,4}\s+(.+)$/gm)) push(m[1])
  for (const m of String(body || '').matchAll(/\*\*([^*]{2,20})\*\*/g)) push(m[1])
  for (const m of String(body || '').matchAll(/`([^`]{2,20})`/g)) push(m[1])
  for (const m of String(body || '').matchAll(/[「『]([^」』]{2,16})[」』]/g)) push(m[1])
  return keys
}

export function gateIndexKey(key: string, title: string, docs: string[], marked = false): boolean {
  const k = String(key || '').toLowerCase()
  if (!k) return false
  if (marked) return true
  if (String(title || '').toLowerCase().includes(k)) return true
  const support = docs.filter((d) => String(d || '').toLowerCase().includes(k)).length
  return support >= 2
}

function markedTerms(body: string): Set<string> {
  const out = new Set<string>()
  for (const re of [/\*\*([^*]{2,20})\*\*/g, /`([^`]{2,20})`/g, /[「『]([^」』]{2,16})[」』]/g]) {
    for (const m of String(body || '').matchAll(re)) out.add(m[1].trim().toLowerCase())
  }
  return out
}

export function evolveExpertIndex(
  id: string,
  opts?: { decay?: number; audit?: boolean }
): ExpertIndexEvolutionResult {
  const prev = readRawIndex(id)
  const now = new Date().toISOString()
  const docs = listKnowledgeDocs(id)
  const allTexts = [readCore(id), ...docs.map((d) => `${d.title}\n${d.body}`)].filter(Boolean)
  const nextEntries: Record<string, ExpertIndexEntry> = {}
  let added = 0
  let decayed = 0
  let keysAdded = 0
  let keysDropped = 0

  for (const doc of docs) {
    const old = prev.entries[doc.path]
    const pageText = `${doc.title}\n${doc.body}`
    const pageLower = pageText.toLowerCase()
    const oldKeys = (old?.keys || []).filter((k) => pageLower.includes(k.toLowerCase()))
    const marked = markedTerms(doc.body)
    const candidates = extractKeys(doc.title, doc.body).filter((k) =>
      gateIndexKey(k, doc.title, allTexts, marked.has(k.toLowerCase()))
    )
    const keys = [...oldKeys]
    for (const k of candidates) {
      if (keys.some((x) => x.toLowerCase() === k.toLowerCase())) continue
      if (keys.length >= MAX_KEYS_PER_ENTRY) break
      keys.push(k)
      keysAdded++
    }
    keysDropped += Math.max(0, (old?.keys || []).length - oldKeys.length)
    if (!old) added++
    let weight = old?.weight ?? 1
    if (opts?.decay !== 0 && old && old.hits === 0 && weight > MIN_WEIGHT) {
      const factor = 1 - (opts?.decay ?? DECAY)
      const nextWeight = Math.max(MIN_WEIGHT, Math.round(weight * factor * 100) / 100)
      if (nextWeight < weight) decayed++
      weight = nextWeight
    }
    nextEntries[doc.path] = {
      slug: doc.path,
      layer: doc.layer,
      title: doc.title,
      keys,
      weight: Math.max(MIN_WEIGHT, Math.min(MAX_WEIGHT, weight)),
      hits: old?.hits ?? 0,
      correct: old?.correct ?? 0,
      wrong: old?.wrong ?? 0,
      createdAt: old?.createdAt || now,
      updatedAt: now,
      lastUsedAt: old?.lastUsedAt,
    }
  }

  let removed = 0
  for (const slug of Object.keys(prev.entries)) {
    if (!nextEntries[slug]) removed++
  }

  const index: ExpertIndex = { version: prev.version + 1, updatedAt: now, entries: nextEntries }
  writeExpertIndex(id, index)
  const result: ExpertIndexEvolutionResult = {
    entries: Object.keys(nextEntries).length,
    added,
    removed,
    decayed,
    keysAdded,
    keysDropped,
    updatedAt: now,
  }
  if (opts?.audit !== false) {
    appendExpertAudit(id, {
      actor: 'auto',
      action: 'index:evolve',
      detail: `KeyStore ${result.entries} 项（新增 ${added} / 移除 ${removed} / 衰减 ${decayed} / 新键 ${keysAdded}）`,
    })
  }
  return result
}

/**
 * 选择性归因：只给「本次实际被检索并注入的条目」按结果调权。
 * - 传入 retrieved（哪怕是空数组）：严格只匹配 retrieved 中的条目 ID，不看输出文本，杜绝伪匹配误伤。
 * - 未传 retrieved：兼容旧调用方，按检索键在文本中的命中取前 3 条。
 * 正确性门控：只有 success/fail/corrected 明确结果调权，unknown 只记命中。
 */
export function attributeExpertUsage(id: string, usage: ExpertUsageSignal): string[] {
  const index = readExpertIndex(id)
  const entries = Object.values(index.entries)
  if (!entries.length) return []
  let selected: ExpertIndexEntry[] = []
  if (Array.isArray(usage.retrieved)) {
    const wanted = new Set<string>()
    for (const r of usage.retrieved) {
      const s = String(r || '').trim().replace(/\\/g, '/')
      if (!s) continue
      wanted.add(s)
      wanted.add(s.replace(/\.md$/, ''))
    }
    if (!wanted.size) return []
    selected = entries.filter((e) => wanted.has(e.slug) || wanted.has(e.slug.replace(/\.md$/, '')))
  } else {
    const text = `${usage.input || ''}\n${usage.output || ''}\n${usage.feedback || ''}`.toLowerCase()
    if (!text.trim()) return []
    selected = entries
      .map((e) => {
        const hits = (e.keys || []).filter((k) => {
          const kk = k.toLowerCase()
          return kk.length >= 2 && text.includes(kk)
        })
        return { entry: e, count: hits.length }
      })
      .filter((m) => m.count > 0)
      .sort((a, b) => b.count - a.count || b.entry.weight - a.entry.weight)
      .slice(0, 3)
      .map((m) => m.entry)
  }
  if (!selected.length) return []
  const now = new Date().toISOString()
  for (const e of selected) {
    e.hits += 1
    e.lastUsedAt = now
    e.updatedAt = now
    if (usage.outcome === 'success') {
      e.correct += 1
      e.weight = Math.min(MAX_WEIGHT, Math.round((e.weight + 0.1) * 100) / 100)
    } else if (usage.outcome === 'fail' || usage.outcome === 'corrected') {
      e.wrong += 1
      e.weight = Math.max(MIN_WEIGHT, Math.round(e.weight * 0.8 * 100) / 100)
    }
  }
  index.updatedAt = now
  writeExpertIndex(id, index)
  return selected.map((e) => e.slug)
}

/** 按 KeyStore 检索知识文档（notes + wiki）：权重 × 命中键数打分，预算受控，不改任何文件 */
export function searchExpertWiki(
  id: string,
  query: string,
  opts?: { limit?: number; budgetChars?: number }
): { hits: ExpertWikiHit[]; chars: number } {
  const q = String(query || '').toLowerCase().trim()
  if (!q) return { hits: [], chars: 0 }
  const docs = listKnowledgeDocs(id)
  const byKey = new Map<string, ExpertKnowledgeDoc>(docs.map((d) => [d.path, d]))
  const entries = Object.values(readExpertIndex(id).entries)
  const scored: Array<{ doc: ExpertKnowledgeDoc; score: number; matched: string[] }> = []
  for (const e of entries) {
    const doc = byKey.get(e.slug)
    if (!doc) continue
    const matched = (e.keys || []).filter((k) => {
      const kk = k.toLowerCase()
      return kk.length >= 2 && (q.includes(kk) || kk.includes(q))
    })
    let score = matched.reduce((acc, k) => acc + 1 + (k.length >= 4 ? 1 : 0), 0) * (e.weight || 1)
    if (doc.title && q.includes(doc.title.toLowerCase())) score += 3
    if (score > 0) scored.push({ doc, score, matched })
  }
  scored.sort((a, b) => b.score - a.score || a.doc.path.localeCompare(b.doc.path))
  const limit = Math.max(1, Math.min(5, opts?.limit ?? 3))
  const budget = Math.max(10, opts?.budgetChars ?? 2500)
  const hits: ExpertWikiHit[] = []
  let chars = 0
  for (const s of scored.slice(0, limit)) {
    const room = budget - chars
    if (room < 2) break
    const body =
      s.doc.body.length <= room
        ? s.doc.body
        : s.doc.body.slice(0, Math.max(0, room - 1)) + '…'
    hits.push({
      slug: s.doc.path,
      path: s.doc.path,
      layer: s.doc.layer,
      reviewRequired: s.doc.provenance.review_required,
      title: s.doc.title,
      body,
      score: Math.round(s.score * 100) / 100,
      matchedKeys: s.matched,
    })
    chars += body.length
  }
  return { hits, chars }
}

export function indexSnapshot(id: string): {
  version: number
  updatedAt: string
  entries: ExpertIndexEntry[]
} {
  const idx = readExpertIndex(id)
  return {
    version: idx.version,
    updatedAt: idx.updatedAt,
    entries: Object.values(idx.entries).sort(
      (a, b) => b.weight - a.weight || a.slug.localeCompare(b.slug)
    ),
  }
}
