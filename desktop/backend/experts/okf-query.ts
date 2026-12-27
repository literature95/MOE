// OKF v0.3 查询引擎（对齐 knowledge-compiler/scripts/vault_query.py）：
// 零索引多字段 Okapi BM25 + 1-hop 认知边扩展 + deprecated 提升替代者 + 渐进披露。
import path from 'path'
import {
  OKF_BM25_B,
  OKF_BM25_K1,
  OKF_CONCEPT_OR_PATTERN_BOOST,
  OKF_DEPRECATED_DEMOTION,
  OKF_EDGE_WEIGHTS,
  OKF_FIELD_WEIGHT,
  OKF_RAW_NOTE_WEIGHT,
  epistemicEdges,
  type OkfNote,
} from './okf-types'
import { listOkfNotes, readOkfIndexAnchor } from './okf-vault'

export interface OkfQueryHit {
  path: string
  title: string
  description: string
  score: number
  excerpt: string
  reviewRequired: boolean
  status: string
  boostedBy?: string
}

export interface OkfEpistemicAlert {
  type: 'SUPERSEDES' | 'CONTRADICTS'
  from: string
  to: string
  message: string
}

export interface OkfQueryResult {
  anchor: string
  hits: OkfQueryHit[]
  alerts: OkfEpistemicAlert[]
  chars: number
}

/** 中文单字 + 二元组 + 英文数字词，零依赖，适配 4B 小上下文 */
export function tokenizeOkf(text: string): string[] {
  const out: string[] = []
  const low = String(text || '').toLowerCase()
  const latin = low.match(/[a-z0-9_]+/g) || []
  out.push(...latin)
  const runs = low.match(/[\u3400-\u9fff]+/g) || []
  for (const run of runs) {
    for (let i = 0; i < run.length; i++) {
      out.push(run[i])
      if (i + 1 < run.length) out.push(run.slice(i, i + 2))
    }
  }
  return out
}

function fieldTokens(note: OkfNote): Record<keyof typeof OKF_FIELD_WEIGHT, string[]> {
  const fm = note.fm
  return {
    title: tokenizeOkf([fm.title, ...(fm.aliases || [])].join(' ')),
    aliases: tokenizeOkf((fm.aliases || []).join(' ')),
    tags: tokenizeOkf([...(fm.tags || []), fm.type || ''].join(' ')),
    headings: tokenizeOkf(note.headings.join(' ')),
    body: tokenizeOkf(note.body),
  }
}

function bm25Field(
  query: string[],
  field: string[],
  avgLen: number,
  df: Map<string, number>,
  n: number
): number {
  if (!field.length || !query.length) return 0
  const tf = new Map<string, number>()
  for (const t of field) tf.set(t, (tf.get(t) || 0) + 1)
  let sum = 0
  for (const q of query) {
    const f = tf.get(q) || 0
    if (!f) continue
    const docFreq = df.get(q) || 1
    const idf = Math.log(1 + (n - docFreq + 0.5) / (docFreq + 0.5))
    sum += idf * ((f * (OKF_BM25_K1 + 1)) / (f + OKF_BM25_K1 * (1 - OKF_BM25_B + OKF_BM25_B * (field.length / avgLen))))
  }
  return sum
}

function excerpt(body: string, queryTerms: string[], maxChars = 240): string {
  const clean = body.replace(/[#*`>\n]/g, ' ').replace(/\s+/g, ' ').trim()
  let idx = -1
  for (const q of queryTerms) {
    if (q.length >= 2) {
      const at = clean.toLowerCase().indexOf(q)
      if (at >= 0) {
        idx = at
        break
      }
    }
  }
  if (idx < 0) return clean.slice(0, maxChars)
  const start = Math.max(0, idx - 60)
  return `${start > 0 ? '…' : ''}${clean.slice(start, start + maxChars)}`
}

/** 主查询：返回渐进披露锚点 + BM25 命中 + 1-hop 认知边告警 */
export function queryOkfVault(
  expertId: string,
  query: string,
  opts: { limit?: number; budgetChars?: number; expandHops?: number } = {}
): OkfQueryResult {
  const anchor = readOkfIndexAnchor(expertId)
  const q = String(query || '').trim()
  if (!q) return { anchor, hits: [], alerts: [], chars: 0 }
  const notes = listOkfNotes(expertId)
  const fields = notes.map((n) => ({ note: n, f: fieldTokens(n) }))
  const qTerms = [...new Set(tokenizeOkf(q))]
  const avg = new Map<keyof typeof OKF_FIELD_WEIGHT, number>()
  for (const key of Object.keys(OKF_FIELD_WEIGHT) as Array<keyof typeof OKF_FIELD_WEIGHT>) {
    avg.set(key, Math.max(1, fields.reduce((s, x) => s + x.f[key].length, 0) / Math.max(1, fields.length)))
  }
  const n = Math.max(1, fields.length)
  const df = new Map<string, number>()
  for (const { f } of fields) {
    for (const term of new Set([...f.title, ...f.aliases, ...f.tags, ...f.headings, ...f.body])) {
      df.set(term, (df.get(term) || 0) + 1)
    }
  }
  const scored = fields.map(({ note, f }) => {
    let score = 0
    for (const key of Object.keys(OKF_FIELD_WEIGHT) as Array<keyof typeof OKF_FIELD_WEIGHT>) {
      score += OKF_FIELD_WEIGHT[key] * bm25Field(qTerms, f[key], avg.get(key) || 1, df, n)
    }
    const rel = note.path
    if (rel.includes('/concepts/') || rel.includes('/patterns/')) score *= OKF_CONCEPT_OR_PATTERN_BOOST
    if (note.fm.status === 'deprecated' || String(note.fm.status) === 'archived') {
      score *= OKF_DEPRECATED_DEMOTION
    }
    if (rel.startsWith('notes/')) score *= OKF_RAW_NOTE_WEIGHT
    return { note, score }
  })
  scored.sort((a, b) => b.score - a.score || a.note.path.localeCompare(b.note.path))
  const byPath = new Map(notes.map((x) => [x.path, x]))
  const hits: OkfQueryHit[] = []
  const alerts: OkfEpistemicAlert[] = []
  const base = scored.filter((x) => x.score > 0)
  const limit = Math.max(1, Math.min(8, opts.limit ?? 4))
  const budget = Math.max(100, opts.budgetChars ?? 2400)
  let chars = 0

  const push = (note: OkfNote, score: number, boostedBy?: string): void => {
    if (hits.some((h) => h.path === note.path)) return
    const ex = excerpt(note.body, qTerms)
    if (chars + ex.length > budget && hits.length >= 1) return
    hits.push({
      path: note.path,
      title: note.fm.title,
      description: note.fm.description || '',
      score: Math.round(score * 100) / 100,
      excerpt: note.path.startsWith('notes/') && note.fm.review_required ? `<untrusted-snippet source="${note.path}">${ex}</untrusted-snippet>` : ex,
      reviewRequired: !!note.fm.review_required,
      status: note.fm.status || 'stable',
      boostedBy,
    })
    chars += ex.length
  }

  for (const s of base.slice(0, limit)) push(s.note, s.score)

  // 1-hop 认知边扩展：deprecated 提升 SUPERSEDES 替代者；SUPERSEDES / CONTRADICTS 作为告警
  if (opts.expandHops !== 0) {
    for (const s of base.slice(0, limit)) {
      for (const edge of epistemicEdges(s.note)) {
        const dest = byPath.get(edge.to)
        if (!dest) continue
        const etype = edge.type.toUpperCase()
        const promote = etype === 'SUPERSEDES' && s.note.fm.status === 'deprecated'
        if (promote) {
          push(dest, s.score * OKF_EDGE_WEIGHTS.SUPERSEDES, `supersedes:${s.note.path}`)
        }
        if (promote || etype === 'CONTRADICTS' || etype === 'SUPERSEDES') {
          alerts.push({
            type: edge.type === 'SUPERSEDES' ? 'SUPERSEDES' : 'CONTRADICTS',
            from: edge.from,
            to: edge.to,
            message: `${edge.from} ${edge.type} ${edge.to}：存在更新或冲突结论，请优先核对 ${dest.fm.title}`,
          })
        } else {
          const w = OKF_EDGE_WEIGHTS[edge.type.toUpperCase()] || OKF_EDGE_WEIGHTS.LINKS_TO
          if (s.score * w > 0.05) push(dest, s.score * w, `${edge.type}:${s.note.path}`)
        }
      }
    }
  }
  return { anchor, hits: hits.slice(0, limit + 2), alerts, chars }
}

/** 写入前查重（对齐 vault-query --check-duplicate） */
export function checkOkfDuplicate(
  expertId: string,
  candidateTitle: string
): { status: 'exists' | 'probable' | 'unknown'; match?: OkfQueryHit } {
  const notes = listOkfNotes(expertId)
  const norm = candidateTitle.toLowerCase().replace(/\s+/g, '')
  const exact = notes.find((n) => n.fm.title.toLowerCase().replace(/\s+/g, '') === norm)
  if (exact) return { status: 'exists', match: hitOf(exact) }
  const cTerms = new Set(tokenizeOkf(candidateTitle).filter((t) => t.length >= 2))
  const similar = notes.find((n) => {
    const tTerms = new Set(tokenizeOkf(String(n.fm.title || '')).filter((t) => t.length >= 2))
    if (!cTerms.size || !tTerms.size) return false
    let inter = 0
    for (const t of cTerms) if (tTerms.has(t)) inter++
    return inter / Math.min(cTerms.size, tTerms.size) >= 0.6
  })
  if (similar) return { status: 'probable', match: hitOf(similar) }
  return { status: 'unknown' }
}

function hitOf(note: OkfNote): OkfQueryHit {
  return {
    path: note.path,
    title: note.fm.title,
    description: note.fm.description || '',
    score: 99,
    excerpt: note.body.slice(0, 240),
    reviewRequired: !!note.fm.review_required,
    status: note.fm.status || 'stable',
  }
}

/** 生成注入系统提示的渐进披露块：先锚点目录，再按预算附命中详情与冲突告警 */
export function buildOkfInjection(
  expertId: string,
  query: string,
  opts: { budgetChars?: number; includeAnchor?: boolean } = {}
): string {
  const budget = opts.budgetChars ?? 2500
  const anchor = opts.includeAnchor === false ? '' : readOkfIndexAnchor(expertId, Math.min(700, Math.floor(budget * 0.3)))
  const r = queryOkfVault(expertId, query, { limit: 3, budgetChars: Math.max(200, budget - anchor.length) })
  const parts: string[] = []
  if (anchor) parts.push(`## 记忆库目录（渐进披露锚点）\n${anchor.trim()}`)
  if (r.hits.length) {
    const body = r.hits
      .map((h) => {
        const badge = h.reviewRequired ? '（AI 草稿，未经人工确认）' : ''
        const stale = h.status === 'deprecated' ? '（已废弃，见替代笔记）' : ''
        return `### ${h.title}${badge}${stale}\n${h.excerpt}`
      })
      .join('\n\n')
    parts.push(`## 按 OKF 检索到的相关知识\n${body.slice(0, Math.max(200, budget - anchor.length))}`)
  }
  if (r.alerts.length) {
    parts.push(`## 认知冲突提示\n${r.alerts.map((a) => `- ${a.message}`).join('\n')}`)
  }
  return parts.join('\n\n')
}

export function okfNoteTitleFromPath(relPath: string): string {
  return path.posix.basename(relPath).replace(/\.md$/, '')
}
