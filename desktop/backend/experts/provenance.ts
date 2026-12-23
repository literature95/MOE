// 溯源元数据（Provenance）与单一写门校验
// 规则对齐 weiwenlan/llm-wiki schema/provenance.md：
//   authorship: AI | HYBRID | HUMAN
//   ai_role:    NONE | EDIT | RESEARCH | DRAFT | FULL
//   read_status: UNREAD | READING | READ | EDITING | ENHANCED | ARCHIVED | DROPPED | STALE
// 核心不变量：
//   1) AI/HYBRID 笔记必须带合法 read_status
//   2) HYBRID 永不降级为 AI
//   3) AI/HYBRID 且 ai_role != NONE 必须有 ai_last_modified 与布尔 review_required
//   4) AI 写必置 review_required: true；只有人工确认（review confirm）才能清除

export type Authorship = 'AI' | 'HYBRID' | 'HUMAN'
export type AiRole = 'NONE' | 'EDIT' | 'RESEARCH' | 'DRAFT' | 'FULL'
export type ReadStatus =
  | 'UNREAD'
  | 'READING'
  | 'READ'
  | 'EDITING'
  | 'ENHANCED'
  | 'ARCHIVED'
  | 'DROPPED'
  | 'STALE'

export interface Provenance {
  authorship: Authorship
  ai_role: AiRole
  read_status: ReadStatus
  ai_last_modified?: string
  human_reviewed_at?: string
  review_required: boolean
  /** 证据来源引用（如 sources/skill.md 或 notes/xxx.md 或 governance/usage.json） */
  sources: string[]
}

const AUTHORSHIPS: Authorship[] = ['AI', 'HYBRID', 'HUMAN']
const AI_ROLES: AiRole[] = ['NONE', 'EDIT', 'RESEARCH', 'DRAFT', 'FULL']
const READ_STATUSES: ReadStatus[] = [
  'UNREAD',
  'READING',
  'READ',
  'EDITING',
  'ENHANCED',
  'ARCHIVED',
  'DROPPED',
  'STALE',
]

function unquote(v: string): string {
  const t = v.trim()
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1)
  }
  return t
}

/** 解析受控 YAML frontmatter（标量与字符串列表）；无 frontmatter 返回空 meta 与原文 */
export function parseFrontmatter(raw: string): { meta: Record<string, unknown>; body: string } {
  const text = String(raw || '').replace(/^﻿/, '')
  if (!text.startsWith('---\n') && !text.startsWith('---\r\n')) return { meta: {}, body: text }
  const end = text.indexOf('\n---', 4)
  if (end < 0) return { meta: {}, body: text }
  const block = text.slice(4, end)
  const rest = text.slice(end + 4).replace(/^\r?\n/, '')
  const meta: Record<string, unknown> = {}
  let listKey: string | null = null
  for (const line of block.split(/\r?\n/)) {
    if (!line.trim()) continue
    const listMatch = line.match(/^\s+-\s+(.*)$/)
    if (listMatch && listKey) {
      const arr = (meta[listKey] as string[]) || []
      arr.push(unquote(listMatch[1]))
      meta[listKey] = arr
      continue
    }
    const m = line.match(/^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/)
    if (!m) continue
    const key = m[1]
    const val = m[2].trim()
    if (val === '') {
      meta[key] = []
      listKey = key
    } else if (val === 'true' || val === 'false') {
      meta[key] = val === 'true'
      listKey = null
    } else {
      meta[key] = unquote(val)
      listKey = null
    }
  }
  return { meta, body: rest }
}

export function serializeFrontmatter(meta: Record<string, unknown>): string {
  const lines: string[] = ['---']
  for (const [k, v] of Object.entries(meta)) {
    if (v === undefined || v === null) continue
    if (Array.isArray(v)) {
      if (!v.length) continue
      lines.push(`${k}:`)
      for (const item of v) lines.push(`  - ${JSON.stringify(String(item))}`)
    } else if (typeof v === 'boolean') {
      lines.push(`${k}: ${v}`)
    } else {
      lines.push(`${k}: ${String(v)}`)
    }
  }
  lines.push('---')
  return lines.join('\n')
}

export function readProvenance(meta: Record<string, unknown>): Provenance {
  const authorship = AUTHORSHIPS.includes(meta.authorship as Authorship)
    ? (meta.authorship as Authorship)
    : 'HUMAN'
  const aiRole = AI_ROLES.includes(meta.ai_role as AiRole) ? (meta.ai_role as AiRole) : 'NONE'
  const readStatus = READ_STATUSES.includes(meta.read_status as ReadStatus)
    ? (meta.read_status as ReadStatus)
    : 'READ'
  const sources = Array.isArray(meta.sources)
    ? (meta.sources as unknown[]).map(String).filter(Boolean)
    : []
  return {
    authorship,
    ai_role: aiRole,
    read_status: readStatus,
    ai_last_modified: meta.ai_last_modified ? String(meta.ai_last_modified) : undefined,
    human_reviewed_at: meta.human_reviewed_at ? String(meta.human_reviewed_at) : undefined,
    review_required: meta.review_required === true || (typeof meta.review_required !== 'boolean' && authorship === 'AI'),
    sources,
  }
}

export function provenanceToMeta(p: Provenance): Record<string, unknown> {
  const out: Record<string, unknown> = {
    authorship: p.authorship,
    ai_role: p.ai_role,
    read_status: p.read_status,
  }
  if (p.ai_last_modified) out.ai_last_modified = p.ai_last_modified
  if (p.human_reviewed_at) out.human_reviewed_at = p.human_reviewed_at
  out.review_required = p.review_required
  out.sources = p.sources
  return out
}

/** 单一写门校验：返回错误信息字符串；通过返回 null */
export function validateProvenance(
  meta: Record<string, unknown>,
  previousAuthorship?: Authorship | null
): string | null {
  if (!meta.authorship || !AUTHORSHIPS.includes(meta.authorship as Authorship)) {
    return 'provenance 缺少合法 authorship（AI / HYBRID / HUMAN）'
  }
  if (meta.ai_role !== undefined && !AI_ROLES.includes(meta.ai_role as AiRole)) {
    return 'provenance ai_role 非法'
  }
  const authorship = meta.authorship as Authorship
  const aiRole = (meta.ai_role || 'NONE') as AiRole
  if (authorship === 'AI' || authorship === 'HYBRID') {
    if (!meta.read_status || !READ_STATUSES.includes(meta.read_status as ReadStatus)) {
      return 'AI/HYBRID 笔记必须携带合法 read_status'
    }
  }
  if (previousAuthorship === 'HYBRID' && authorship === 'AI') {
    return 'HYBRID 不能降级为 AI'
  }
  if ((authorship === 'AI' || authorship === 'HYBRID') && aiRole !== 'NONE') {
    if (!meta.ai_last_modified || typeof meta.ai_last_modified !== 'string') {
      return 'AI/HYBRID 修改必须记录 ai_last_modified'
    }
    if (typeof meta.review_required !== 'boolean') {
      return 'AI/HYBRID 必须显式声明布尔 review_required'
    }
  }
  return null
}

function isoMinute(at: Date): string {
  return at.toISOString().slice(0, 16) + ':00Z'
}

function unionEvidence(prev: string[], added: string[]): string[] {
  const out: string[] = []
  for (const e of [...prev, ...added]) {
    const s = String(e || '').trim()
    if (s && !out.includes(s)) out.push(s)
  }
  return out
}

/** 新建或 AI 重写一篇笔记的 provenance：总是 review_required: true */
export function newAiProvenance(
  at: Date,
  evidence: string[],
  opts?: { isNew?: boolean; aiRole?: AiRole }
): Provenance {
  return {
    authorship: 'AI',
    ai_role: opts?.aiRole || (opts?.isNew ? 'FULL' : 'EDIT'),
    read_status: 'UNREAD',
    ai_last_modified: isoMinute(at),
    review_required: true,
    sources: unionEvidence([], evidence),
  }
}

/** AI 编辑已有笔记：HUMAN/HYBRID → HYBRID，AI 保持 AI；重新标 review_required: true 并累加证据 */
export function applyAiEditProvenance(
  prev: Provenance | null,
  at: Date,
  evidence: string[],
  aiRole: AiRole = 'EDIT'
): Provenance {
  const base = prev || null
  return {
    authorship: base && (base.authorship === 'HUMAN' || base.authorship === 'HYBRID') ? 'HYBRID' : 'AI',
    ai_role: aiRole,
    read_status: base?.read_status || 'UNREAD',
    ai_last_modified: isoMinute(at),
    human_reviewed_at: base?.human_reviewed_at,
    review_required: true,
    sources: unionEvidence(base?.sources || [], evidence),
  }
}

/** 人工直接编辑：纯人工为 HUMAN；编辑过 AI 草稿则标 HYBRID；人工编辑视为已审 */
export function applyHumanEditProvenance(prev: Provenance | null, at: Date): Provenance {
  return {
    authorship: prev && (prev.authorship === 'AI' || prev.authorship === 'HYBRID') ? 'HYBRID' : 'HUMAN',
    ai_role: prev && prev.ai_role !== 'NONE' ? prev.ai_role : 'NONE',
    read_status: prev && prev.ai_role !== 'NONE' ? 'EDITING' : prev?.read_status || 'READ',
    ai_last_modified: prev?.ai_last_modified,
    human_reviewed_at: isoMinute(at),
    review_required: false,
    sources: prev?.sources ? [...prev.sources] : [],
  }
}

/** 人工确认评审（review confirm）：唯一清除 review_required 的审核动作，写 human_reviewed_at */
export function confirmReviewProvenance(prev: Provenance, at: Date, readStatus: ReadStatus): Provenance {
  return {
    ...prev,
    authorship: prev.authorship === 'HUMAN' ? 'HUMAN' : 'HYBRID',
    read_status: readStatus,
    human_reviewed_at: isoMinute(at),
    review_required: false,
  }
}
