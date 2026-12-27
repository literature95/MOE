// OKF v0.3 严格审计（对齐 knowledge-compiler/scripts/vault_lint.py）。
// 只读：不修改任何文件。覆盖 frontmatter、信任时效 fail-closed、链接与认知边、
// 生命周期链、索引漂移、log.md 格式与重复标题。
import fs from 'fs'
import { getExpertDir } from './wiki'
import { OKF_EDGE_TYPES, hasValidHumanVerification } from './okf-types'
import { OKF_WIKI_DIRS, listOkfNotes, okfNotePath, renderOkfRootIndex } from './okf-vault'
import type { OkfNote } from './okf-types'

export interface OkfLintIssue {
  level: 'error' | 'warning' | 'info'
  code: string
  path: string
  message: string
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/
const VALID_STATUS = new Set(['draft', 'stable', 'deprecated'])

export function lintOkfVault(expertId: string): OkfLintIssue[] {
  const issues: OkfLintIssue[] = []
  const dir = getExpertDir(expertId)
  const notes = listOkfNotes(expertId)
  const byPath = new Map<string, OkfNote>(notes.map((n) => [n.path, n]))
  const byTitle = new Map<string, string[]>()

  checkReservedFiles(expertId, issues)
  for (const n of notes) {
    checkFrontmatter(n, issues, byTitle)
    checkLinks(n, issues, byPath)
  }
  for (const [title, paths] of byTitle) {
    if (paths.length > 1) {
      issues.push({
        level: 'warning',
        code: 'duplicate_title',
        path: paths[0],
        message: `标题「${title}」重复出现在 ${paths.length} 篇笔记中`,
      })
    }
  }
  checkIndexDrift(expertId, notes, issues)
  checkLogFormat(dir, issues)
  return issues
}

function checkReservedFiles(expertId: string, issues: OkfLintIssue[]): void {
  const root = okfNotePath(expertId, 'index.md')
  if (!fs.existsSync(root)) {
    issues.push({ level: 'error', code: 'missing_root_index', path: 'index.md', message: '缺少 OKF 根 index.md' })
  } else {
    const raw = fs.readFileSync(root, 'utf-8')
    if (!/^---\r?\n[\s\S]*?\r?\n---/.test(raw)) {
      issues.push({ level: 'error', code: 'index_frontmatter', path: 'index.md', message: '根 index.md 缺少 YAML frontmatter' })
    } else {
      const head = raw.slice(0, raw.indexOf('---', 4))
      if (!head.includes('okf_version: "0.3"')) {
        issues.push({ level: 'error', code: 'okf_version', path: 'index.md', message: '根 index.md 必须声明 okf_version: "0.3"' })
      }
      if (!head.includes('title:') || !head.includes('description:')) {
        issues.push({ level: 'warning', code: 'index_meta', path: 'index.md', message: '根 index.md 缺少 title 或 description' })
      }
    }
  }
  for (const sub of OKF_WIKI_DIRS) {
    const p = okfNotePath(expertId, `wiki/${sub}/index.md`)
    if (!fs.existsSync(p)) continue
    const raw = fs.readFileSync(p, 'utf-8')
    if (raw.startsWith('---')) {
      issues.push({ level: 'error', code: 'subindex_frontmatter', path: `wiki/${sub}/index.md`, message: 'OKF v0.3 §8 子目录 index.md 不得包含 frontmatter' })
    }
  }
  const log = okfNotePath(expertId, 'log.md')
  if (!fs.existsSync(log)) {
    issues.push({ level: 'warning', code: 'missing_log', path: 'log.md', message: '缺少 OKF 审计日志 log.md' })
  }
}

function checkFrontmatter(n: OkfNote, issues: OkfLintIssue[], byTitle: Map<string, string[]>): void {
  const isWiki = n.path.startsWith('wiki/')
  const fm = n.fm
  if (!fm.title) {
    issues.push({
      level: isWiki ? 'error' : 'warning',
      code: 'missing_title',
      path: n.path,
      message: isWiki ? '缺少 title' : '草稿缺少 title（可用文件名代替，建议人工确认时补齐）',
    })
  } else {
    const arr = byTitle.get(fm.title) || []
    arr.push(n.path)
    byTitle.set(fm.title, arr)
  }
  if (isWiki) {
    if (!fm.description) issues.push({ level: 'warning', code: 'missing_description', path: n.path, message: 'wiki 笔记缺少一句话 description' })
    if (!fm.created || !DATE_RE.test(String(fm.created))) {
      issues.push({ level: 'warning', code: 'created_format', path: n.path, message: 'created 应为 YYYY-MM-DD' })
    }
    if (!fm.generated?.by || !TS_RE.test(String(fm.generated?.at || ''))) {
      issues.push({ level: 'error', code: 'generated_missing', path: n.path, message: 'wiki 笔记必须有 generated.{by, at}（RFC 3339）' })
    }
  }
  if (fm.status !== undefined && !VALID_STATUS.has(fm.status)) {
    issues.push({ level: 'error', code: 'invalid_status', path: n.path, message: `status 非法：${String(fm.status)}` })
  }
  // 信任时效 fail-closed：AI 笔记不得自带 verified；已有 verified 必须晚于或等于 generated.at
  if (fm.authorship === 'AI' && fm.verified?.length) {
    issues.push({ level: 'warning', code: 'ai_verified', path: n.path, message: 'AI 草稿不应携带 verified，须经人工确认' })
  }
  if (fm.verified?.length && fm.generated?.at) {
    for (const v of fm.verified) {
      if (!v.by || !TS_RE.test(String(v.at || ''))) {
        issues.push({ level: 'error', code: 'verified_shape', path: n.path, message: 'verified 条目必须含 by 与 RFC 3339 at' })
      } else if (Date.parse(v.at) < Date.parse(fm.generated.at)) {
        issues.push({ level: 'error', code: 'stale_verification', path: n.path, message: 'verified.at < generated.at，正文变更后旧确认已失效' })
      }
    }
    if (!hasValidHumanVerification(fm)) {
      issues.push({ level: 'warning', code: 'no_current_verification', path: n.path, message: '无有效的当前确认记录' })
    }
  }
  if (fm.status === 'deprecated' && !fm.superseded_by) {
    issues.push({ level: 'error', code: 'deprecated_without_replacement', path: n.path, message: 'status: deprecated 必须给出 superseded_by' })
  }
  if (fm.stale_after) {
    const t = Date.parse(fm.stale_after)
    if (!Number.isFinite(t)) {
      issues.push({ level: 'error', code: 'stale_after_format', path: n.path, message: 'stale_after 格式无效' })
    } else if (t < Date.now()) {
      issues.push({ level: 'warning', code: 'stale_note', path: n.path, message: '笔记已超过 stale_after，需复核' })
    }
  }
  if (!n.body.trim()) {
    issues.push({ level: 'warning', code: 'empty_body', path: n.path, message: '笔记正文为空' })
  }
  if (n.body.includes('\\|')) {
    issues.push({ level: 'warning', code: 'escaped_pipe', path: n.path, message: '表格内 wikilink 不得转义管道符 \\|' })
  }
}

function checkLinks(n: OkfNote, issues: OkfLintIssue[], byPath: Map<string, OkfNote>): void {
  for (const link of n.links) {
    if (!byPath.has(link) && !link.endsWith('/index.md')) {
      issues.push({ level: 'warning', code: 'broken_link', path: n.path, message: `链接目标不存在：${link}` })
    }
  }
  for (const kind of OKF_EDGE_TYPES) {
    const targets = n.fm[`x-kc-${kind}`]
    if (!Array.isArray(targets)) continue
    for (const raw of targets) {
      const target = String(raw || '').replace(/^\/+/, '')
      if (target && !byPath.has(target)) {
        issues.push({ level: 'warning', code: 'broken_epistemic_edge', path: n.path, message: `x-kc-${kind} 目标不存在：${target}` })
      }
    }
  }
  if (n.fm.superseded_by) {
    const target = String(n.fm.superseded_by).replace(/^\/+/, '')
    const dest = byPath.get(target)
    if (!dest) {
      issues.push({ level: 'error', code: 'broken_superseded_by', path: n.path, message: `superseded_by 目标不存在：${target}` })
    } else if (dest.fm.status === 'deprecated') {
      issues.push({ level: 'error', code: 'deprecated_chain', path: n.path, message: `superseded_by 指向同样已废弃的笔记：${target}` })
    }
  }
}

function checkIndexDrift(expertId: string, notes: OkfNote[], issues: OkfLintIssue[]): void {
  const root = okfNotePath(expertId, 'index.md')
  if (!fs.existsSync(root)) return
  const raw = fs.readFileSync(root, 'utf-8')
  const expected = renderOkfRootIndex(expertId)
  if (raw.trim() !== expected.trim()) {
    issues.push({ level: 'info', code: 'index_drift', path: 'index.md', message: '根 index.md 与当前知识库不一致，可调用重建索引同步' })
  }
  const known = new Set(notes.map((n) => n.path))
  const linked = [...raw.matchAll(/\]\(([^)]+\.md)\)/g)].map((m) => {
    const href = decodeURIComponent(m[1])
    return href.startsWith('/') ? href.slice(1) : href
  })
  for (const l of linked) {
    if (!known.has(l) && !l.endsWith('/index.md') && l !== 'purpose.md' && l !== 'log.md') {
      issues.push({ level: 'warning', code: 'index_broken_entry', path: 'index.md', message: `索引指向不存在的文件：${l}` })
    }
  }
}

function checkLogFormat(dir: string, issues: OkfLintIssue[]): void {
  const full = `${dir}/log.md`
  if (!fs.existsSync(full)) return
  const raw = fs.readFileSync(full, 'utf-8').trim()
  if (raw.startsWith('---')) {
    issues.push({ level: 'error', code: 'log_frontmatter', path: 'log.md', message: 'OKF v0.3 §9 log.md 不得包含 frontmatter' })
    return
  }
  let lastDate = ''
  for (const line of raw.split('\n')) {
    if (!line.startsWith('## ')) continue
    const d = line.slice(3).trim()
    if (!DATE_RE.test(d)) {
      issues.push({ level: 'error', code: 'log_date_heading', path: 'log.md', message: `log.md 日期标题须为 ## YYYY-MM-DD：${line}` })
    } else if (lastDate && d > lastDate) {
      issues.push({ level: 'warning', code: 'log_order', path: 'log.md', message: 'log.md 应按日期倒序（最新在前）' })
    }
    lastDate = d
  }
}

export function lintOkfSummary(expertId: string): {
  errors: number
  warnings: number
  infos: number
  issues: OkfLintIssue[]
} {
  const issues = lintOkfVault(expertId)
  return {
    errors: issues.filter((i) => i.level === 'error').length,
    warnings: issues.filter((i) => i.level === 'warning').length,
    infos: issues.filter((i) => i.level === 'info').length,
    issues,
  }
}
