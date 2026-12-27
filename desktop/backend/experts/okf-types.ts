// OKF v0.3 (Open Knowledge Format) 核心类型与零依赖 YAML frontmatter 编解码。
// 严格对齐 GoogleCloudPlatform/knowledge-compiler 的 okf_spec.md 与 vault_query.py 常量。
// 仅用于专家记忆层：不改动 sources/ 不可变证据，不绕过 write-gate.ts。
import fs from 'fs'
import path from 'path'
import { getExpertDir, hashText, writeTextFile } from './wiki'

export type OkfStatus = 'draft' | 'stable' | 'deprecated'

export const OKF_EDGE_TYPES = [
  'supersedes',
  'contradicts',
  'corroborates',
  'extends',
  'complements',
] as const
export type OkfEdgeType = (typeof OKF_EDGE_TYPES)[number]

/** 1-hop 认知边扩展权重（对齐 vault_query.py _GRAPH_EDGE_WEIGHTS） */
export const OKF_EDGE_WEIGHTS: Record<string, number> = {
  SUPERSEDES: 0.85,
  CONTRADICTS: 0.48,
  CORROBORATES: 0.42,
  EXTENDS: 0.38,
  COMPLEMENTS: 0.28,
  LINKS_TO: 0.1,
}

/** 多字段 Okapi BM25 参数与权重（对齐 vault_query.py） */
export const OKF_BM25_K1 = 1.5
export const OKF_BM25_B = 0.75
export const OKF_FIELD_WEIGHT = {
  title: 3.0,
  aliases: 2.5,
  tags: 2.0,
  headings: 1.5,
  body: 1.0,
} as const
export const OKF_CONCEPT_OR_PATTERN_BOOST = 1.2
export const OKF_DEPRECATED_DEMOTION = 0.4
export const OKF_RAW_NOTE_WEIGHT = 0.7

export interface OkfActor {
  by: string
  at: string
}

export interface OkfSourceRef {
  id: string
  resource: string
  title?: string
  author?: string
}

/** OKF v0.3 §4–§10 frontmatter 标准字段 */
export interface OkfFrontmatter {
  okf_version?: string
  title: string
  type?: string
  description?: string
  created?: string
  updated?: string
  tags?: string[]
  status?: OkfStatus
  superseded_by?: string
  stale_after?: string
  sources?: OkfSourceRef[]
  generated?: OkfActor
  verified?: OkfActor[]
  aliases?: string[]
  authorship?: string
  ai_role?: string
  read_status?: string
  review_required?: boolean
  /** AI 草稿层标识：MoE 对 OKF 的扩展，位于 notes/，待人审后再编译进 wiki/ */
  'x-kc-supersedes'?: string[]
  'x-kc-contradicts'?: string[]
  'x-kc-corroborates'?: string[]
  'x-kc-extends'?: string[]
  'x-kc-complements'?: string[]
  [key: string]: unknown
}

export interface OkfNote {
  /** bundle 根相对路径，如 wiki/concepts/xxx.md 或 notes/xxx.md */
  path: string
  fm: OkfFrontmatter
  body: string
  sha256: string
  /** 正文中的 [[wikilink]] 与相对 .md 链接目标（bundle 根相对路径） */
  links: string[]
  /** 正文中的 # 标题行 */
  headings: string[]
}

export interface OkfEpistemicEdge {
  from: string
  to: string
  type: OkfEdgeType | 'SUPERSEDES'
}

const FM_RE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/

/** 轻量 YAML 子集解析：标量、字符串数组、对象数组、{by, at} 内联对象 */
export function parseYamlLite(text: string): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim() || line.trim().startsWith('#')) {
      i++
      continue
    }
    const m = /^([A-Za-z0-9_\-]+):\s*(.*)$/.exec(line)
    if (!m) {
      i++
      continue
    }
    const key = m[1]
    const val = m[2].trim()
    if (val === '') {
      const items: unknown[] = []
      let j = i + 1
      while (j < lines.length) {
        const l = lines[j]
        if (/^\s*-\s+/.test(l)) {
          const item = l.replace(/^\s*-\s+/, '').trim()
          if (item.startsWith('{')) {
            items.push(parseInlineObject(item))
          } else {
            items.push(unquote(item))
          }
          j++
          continue
        }
        if (/^\s+[A-Za-z0-9_\-]+:/.test(l)) {
          const sub: Record<string, unknown> = {}
          while (j < lines.length && /^\s+[A-Za-z0-9_\-]+:/.test(lines[j])) {
            const sm = /^\s+([A-Za-z0-9_\-]+):\s*(.*)$/.exec(lines[j])
            if (sm) sub[sm[1]] = parseScalar(sm[2].trim())
            j++
          }
          if (Object.keys(sub).length) items.push(sub)
          continue
        }
        break
      }
      out[key] = items
      i = j
      continue
    }
    if (val.startsWith('[') && val.endsWith(']')) {
      out[key] = val
        .slice(1, -1)
        .split(',')
        .map((x) => unquote(x.trim()))
        .filter(Boolean)
    } else if (val.startsWith('{') && val.endsWith('}')) {
      out[key] = parseInlineObject(val)
    } else {
      out[key] = parseScalar(val)
    }
    i++
  }
  return out
}

function unquote(s: string): string {
  const t = s.trim()
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1)
  }
  return t
}

function parseScalar(s: string): unknown {
  if (s === 'true') return true
  if (s === 'false') return false
  return unquote(s)
}

function parseInlineObject(s: string): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  const inner = s.replace(/^\{/, '').replace(/\}$/, '')
  for (const part of inner.split(',')) {
    const idx = part.indexOf(':')
    if (idx < 0) continue
    out[part.slice(0, idx).trim()] = parseScalar(part.slice(idx + 1).trim())
  }
  return out
}

function yamlScalar(v: unknown): string {
  if (v === true) return 'true'
  if (v === false) return 'false'
  const s = String(v ?? '')
  if (!s) return '""'
  if (/[:#\[\]{}&*!|>'"%@`\n]/.test(s) || s.trim() !== s) return `"${s.replace(/"/g, '\\"')}"`
  return s
}

/** 序列化 OKF frontmatter（字段顺序固定，避免写入抖动） */
export function stringifyOkfFrontmatter(fm: OkfFrontmatter): string {
  const lines: string[] = ['---']
  const simple = [
    'okf_version',
    'title',
    'type',
    'description',
    'created',
    'updated',
    'tags',
    'status',
    'superseded_by',
    'stale_after',
    'sources',
    'generated',
    'verified',
    'aliases',
    'authorship',
    'ai_role',
    'read_status',
    'review_required',
    ...OKF_EDGE_TYPES.map((e) => `x-kc-${e}`),
  ]
  for (const key of simple) {
    const v = fm[key]
    if (v === undefined || v === null || v === '') continue
    if (Array.isArray(v)) {
      if (!v.length) continue
      lines.push(`${key}:`)
      for (const item of v) {
        if (item && typeof item === 'object') {
          const obj = item as Record<string, unknown>
          lines.push(
            `  - { ${Object.entries(obj)
              .map(([k, x]) => `${k}: ${yamlScalar(x)}`)
              .join(', ')} }`
          )
        } else {
          lines.push(`  - ${yamlScalar(item)}`)
        }
      }
    } else if (v && typeof v === 'object') {
      const obj = v as Record<string, unknown>
      lines.push(`${key}: { ${Object.entries(obj)
        .map(([k, x]) => `${k}: ${yamlScalar(x)}`)
        .join(', ')} }`)
    } else {
      lines.push(`${key}: ${yamlScalar(v)}`)
    }
  }
  lines.push('---')
  return lines.join('\n')
}

/** 解析一篇 OKF 笔记（含 frontmatter、正文链接、SHA-256） */
export function parseOkfNote(relPath: string, raw: string): OkfNote {
  const norm = relPath.replace(/\\/g, '/').replace(/^\/+/, '')
  const m = FM_RE.exec(raw.replace(/\r\n/g, '\n'))
  const fm = (m ? parseYamlLite(m[1]) : {}) as OkfFrontmatter
  const body = m ? m[2].trim() : raw.trim()
  const links = extractLinks(norm, body)
  const headings = body
    .split('\n')
    .filter((l) => /^#{1,6}\s+/.test(l))
    .map((l) => l.replace(/^#{1,6}\s+/, '').trim())
  return {
    path: norm,
    fm,
    body,
    sha256: hashText(raw),
    links,
    headings,
  }
}

export function extractLinks(relPath: string, body: string): string[] {
  const out = new Set<string>()
  const baseDir = path.posix.dirname(relPath)
  const wikiRe = /\[\[([^\[\]|\n]{1,512})(?:\|[^\[\]\n]{1,512})?\]\]/g
  let m: RegExpExecArray | null
  while ((m = wikiRe.exec(body))) {
    const target = m[1].trim()
    const resolved = resolveLinkTarget(baseDir, target)
    if (resolved) out.add(resolved)
  }
  const mdRe = /(?<!!)\[[^\[\]\n]{1,512}\]\(([^()\n]{1,512})\)/g
  while ((m = mdRe.exec(body))) {
    const href = decodeURIComponent(m[1].trim().split('#')[0])
    if (!href || /^[a-z]+:/i.test(href) || href.startsWith('/')) continue
    const resolved = path.posix.normalize(path.posix.join(baseDir, href))
    if (resolved.startsWith('..')) continue
    out.add(resolved)
  }
  return [...out]
}

export function resolveLinkTarget(baseDir: string, target: string): string | null {
  const clean = target.replace(/\\/g, '/').replace(/^\/+/, '').split('#')[0].trim()
  if (!clean || clean.includes('..')) return null
  const withExt = clean.endsWith('.md') ? clean : `${clean}.md`
  if (withExt.includes('/')) {
    return path.posix.normalize(path.posix.join(baseDir, withExt))
  }
  const direct = path.posix.normalize(path.posix.join(baseDir, withExt))
  if (fs.existsSync(path.join(getExpertDir(activeExpertId), direct))) return direct
  const search = [
    `wiki/entities/${withExt}`,
    `wiki/concepts/${withExt}`,
    `wiki/patterns/${withExt}`,
    `wiki/synthesis/${withExt}`,
    `wiki/sources/${withExt}`,
    `wiki/comparisons/${withExt}`,
    `notes/${withExt}`,
  ]
  return search.find((p) => fs.existsSync(path.join(getExpertDir(activeExpertId), p))) || null
}

/** 当前正在操作的专家 id：由 okf-vault 的读写入口短时设置 */
let activeExpertId = ''
export function withOkfExpert<T>(id: string, fn: () => T): T {
  const prev = activeExpertId
  activeExpertId = id
  try {
    return fn()
  } finally {
    activeExpertId = prev
  }
}

/** 从 frontmatter 中取五类认知边（x-kc-*，bundle 根相对路径） */
export function epistemicEdges(note: OkfNote): OkfEpistemicEdge[] {
  const out: OkfEpistemicEdge[] = []
  for (const kind of OKF_EDGE_TYPES) {
    const vals = note.fm[`x-kc-${kind}`]
    if (!Array.isArray(vals)) continue
    for (const v of vals) {
      const target = String(v || '').replace(/^\/+/, '').trim()
      if (target) out.push({ from: note.path, to: target, type: kind })
    }
  }
  if (note.fm.status === 'deprecated' && note.fm.superseded_by) {
    out.push({
      from: note.path,
      to: String(note.fm.superseded_by).replace(/^\/+/, '').trim(),
      type: 'SUPERSEDES',
    })
  }
  return out
}

export function hasValidHumanVerification(fm: OkfFrontmatter): boolean {
  const genAt = Date.parse(fm.generated?.at || '')
  if (!Number.isFinite(genAt)) return false
  return (fm.verified || []).some((v) => {
    const at = Date.parse(v.at || '')
    return Number.isFinite(at) && at >= genAt && !!v.by
  })
}

export function okfDate(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
}

/** 写 OKF 笔记：保留原有 created，正文变更时 bump generated.at 使旧 verified 失效 */
export function writeOkfNoteText(
  expertId: string,
  relPath: string,
  fm: OkfFrontmatter,
  body: string
): string {
  const full = path.join(getExpertDir(expertId), relPath)
  const prev = fs.existsSync(full) ? parseOkfNote(relPath, fs.readFileSync(full, 'utf-8')) : null
  const now = okfDate()
  const next: OkfFrontmatter = {
    ...fm,
    created: fm.created || prev?.fm.created || now.slice(0, 10),
    generated: fm.generated || { by: fm.authorship === 'AI' ? 'moe/okf-distill' : 'moe/okf', at: now },
  }
  if (prev && prev.body !== body.trim() && next.generated) {
    let genAt = Date.parse(now)
    const maxVerified = Math.max(
      0,
      ...(prev.fm.verified || []).map((v) => {
        const t = Date.parse(v.at || '')
        return Number.isFinite(t) ? t : 0
      })
    )
    // 正文变更后 generated.at 必须严格晚于既有 verified，确保同秒内旧确认也 fail-closed 失效
    if (maxVerified >= genAt) genAt = maxVerified + 1000
    next.generated = { ...next.generated, at: new Date(genAt).toISOString().replace(/\.\d{3}Z$/, 'Z') }
  }
  const cleanBody = body.trim()
  const content = cleanBody.startsWith('# ') ? cleanBody : `# ${next.title}\n\n${cleanBody}`
  const text = `${stringifyOkfFrontmatter(next)}\n\n${content}\n`
  writeTextFile(full, text)
  return text
}
