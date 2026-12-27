// 项目（工作区）层记忆 —— 三层记忆分离的中间层。
//
// 三层职责：
//   专家层（全局）  ~/.moe/experts/<id>/   跨项目通用的专业能力与知识
//   项目层（工作区） <workspace>/.moe/      这个项目自己的约定、决策、真相（跟着项目走，可入 git）
//   任务层（单任务） ~/.moe/missions/<id>/ 当前这次任务的状态与人设
//
// 设计约束：
// - 复用 OKF v0.3 frontmatter 编解码，与专家层同格式，便于统一检索与迁移。
// - 保留文件：INDEX.md（锚点，带 okf_version）、TRUTH.md（项目真相）、journal.md（变更日志，追加式）。
// - 写门同构：AI 只能写 notes/ 待审草稿（review_required: true、无 verified）；
//   人工确认后才升格为稳定条目，并可进入 TRUTH.md。AI 永远不直接改 TRUTH.md。
// - 历史不改写：更新条目时旧版本归档到 history/。
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { parseYamlLite, stringifyOkfFrontmatter, type OkfFrontmatter } from '../experts/okf-types'

/** 项目记忆在���作区内的目录名 */
export const PROJECT_MEMORY_DIR = '.moe'

/** 项目层条目类型（比专家层更贴近工程实践） */
export type ProjectNoteKind = 'fact' | 'decision' | 'preference' | 'lesson' | 'constraint' | 'note'

export const PROJECT_NOTE_KINDS: ProjectNoteKind[] = [
  'fact',
  'decision',
  'preference',
  'lesson',
  'constraint',
  'note',
]

/** 允许进入 TRUTH.md 的条目类型（项目级不变量） */
export const TRUTH_ELIGIBLE_KINDS: ProjectNoteKind[] = ['decision', 'constraint']

export interface ProjectNote {
  /** bundle 根相对路径，如 notes/xxx.md */
  path: string
  fm: OkfFrontmatter
  body: string
  kind: ProjectNoteKind
  sha256: string
  created: string
  updated: string
}

export interface ProjectHit extends ProjectNote {
  score: number
}

export interface ProjectMemoryStats {
  workspace: string
  root: string
  exists: boolean
  notes: number
  pending: number
  verified: number
  truthEntries: number
  archived: number
  journalEntries: number
}

const MAX_NOTE_CHARS = 8000
const MAX_NOTES = 500
const MAX_TRUTH_CHARS = 20000

// ===== 路径 =====

/** 项目记忆根目录：<workspace>/.moe */
export function projectMemoryRoot(workspace: string): string {
  const ws = String(workspace || '').trim()
  if (!ws) return ''
  return path.join(path.resolve(ws), PROJECT_MEMORY_DIR)
}

function notesDir(root: string): string {
  return path.join(root, 'notes')
}
function historyDir(root: string): string {
  return path.join(root, 'history')
}
function indexPath(root: string): string {
  return path.join(root, 'INDEX.md')
}
function truthPath(root: string): string {
  return path.join(root, 'TRUTH.md')
}
function journalPath(root: string): string {
  return path.join(root, 'journal.md')
}

/** 防路径穿越：只允许 bundle 根下的相对路径 */
function safeRel(relPath: string): string | null {
  const clean = String(relPath || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .trim()
  if (!clean || clean.includes('..') || /^[A-Za-z]:/.test(clean)) return null
  return clean
}

function safeSlug(title: string): string {
  const base = String(title || '')
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
  return base || `note-${Date.now().toString(36)}`
}

function hashText(text: string): string {
  return crypto.createHash('sha256').update(String(text || '')).digest('hex')
}

function today(): string {
  return new Date().toISOString().slice(0, 10)
}

function nowIso(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
}

/** 原子写（同目录临时文件 + rename） */
function atomicWrite(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${Date.now()}.tmp`)
  try {
    fs.writeFileSync(tmp, text, 'utf-8')
    fs.renameSync(tmp, file)
  } catch (e) {
    try {
      fs.unlinkSync(tmp)
    } catch {
      /* 忽略清理失败 */
    }
    throw e
  }
}

// ===== 目录拓扑 =====

/** 初始化项目记忆目录与保留文件（幂等） */
export function ensureProjectVault(workspace: string): string {
  const root = projectMemoryRoot(workspace)
  if (!root) return ''
  fs.mkdirSync(notesDir(root), { recursive: true })
  fs.mkdirSync(historyDir(root), { recursive: true })
  if (!fs.existsSync(indexPath(root))) {
    atomicWrite(indexPath(root), renderIndex([]))
  }
  if (!fs.existsSync(truthPath(root))) {
    atomicWrite(truthPath(root), renderTruth([]))
  }
  if (!fs.existsSync(journalPath(root))) {
    atomicWrite(journalPath(root), '# 项目记忆变更日志\n\n')
  }
  return root
}

// ===== 解析 =====

function parseNote(relPath: string, raw: string): ProjectNote {
  const norm = relPath.replace(/\\/g, '/')
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw.replace(/\r\n/g, '\n'))
  const fm = (m ? parseYamlLite(m[1]) : {}) as OkfFrontmatter
  const body = m ? m[2].trim() : raw.trim()
  const rawKind = String(fm.type || fm['x-project-kind'] || 'note').toLowerCase() as ProjectNoteKind
  const kind = PROJECT_NOTE_KINDS.includes(rawKind) ? rawKind : 'note'
  return {
    path: norm,
    fm,
    body,
    kind,
    sha256: hashText(raw),
    created: String(fm.created || ''),
    updated: String(fm.updated || fm.created || ''),
  }
}

/** 列出全部项目层条目（按 updated 倒序） */
export function listProjectNotes(workspace: string): ProjectNote[] {
  const root = projectMemoryRoot(workspace)
  if (!root || !fs.existsSync(notesDir(root))) return []
  const out: ProjectNote[] = []
  for (const name of fs.readdirSync(notesDir(root))) {
    if (!name.endsWith('.md')) continue
    const rel = `notes/${name}`
    try {
      out.push(parseNote(rel, fs.readFileSync(path.join(notesDir(root), name), 'utf-8')))
    } catch {
      /* 跳过坏文件 */
    }
  }
  out.sort((a, b) => String(b.updated).localeCompare(String(a.updated)))
  return out
}

/** 读取单条条目 */
export function getProjectNote(workspace: string, relPath: string): ProjectNote | null {
  const root = projectMemoryRoot(workspace)
  const rel = safeRel(relPath)
  if (!root || !rel) return null
  const full = path.join(root, rel)
  if (!full.startsWith(root)) return null
  if (!fs.existsSync(full)) return null
  try {
    return parseNote(rel, fs.readFileSync(full, 'utf-8'))
  } catch {
    return null
  }
}

// ===== 保留文件渲染 =====

function renderIndex(notes: ProjectNote[]): string {
  const lines: string[] = []
  lines.push('---')
  lines.push('okf_version: "0.3"')
  lines.push('title: 项目记忆索引')
  lines.push('type: index')
  lines.push(`created: ${today()}`)
  lines.push(`updated: ${today()}`)
  lines.push('---')
  lines.push('')
  lines.push('# 项目记忆索引')
  lines.push('')
  lines.push('> 本文件由系统重建，是项目层记忆的入口锚点；正文条目在 notes/ 下。')
  lines.push('')
  if (!notes.length) {
    lines.push('（暂无条目）')
    lines.push('')
    return lines.join('\n')
  }
  const byKind = new Map<ProjectNoteKind, ProjectNote[]>()
  for (const n of notes) {
    const arr = byKind.get(n.kind) || []
    arr.push(n)
    byKind.set(n.kind, arr)
  }
  for (const kind of PROJECT_NOTE_KINDS) {
    const arr = byKind.get(kind)
    if (!arr || !arr.length) continue
    lines.push(`## ${kind}`)
    lines.push('')
    for (const n of arr) {
      const desc = String(n.fm.description || n.body.slice(0, 60).replace(/\s+/g, ' ')).trim()
      const flag = n.fm.review_required ? '（待审）' : n.fm.verified?.length ? '' : '（草稿）'
      lines.push(`- [${n.fm.title || n.path}](${n.path})${flag} — ${desc}`)
    }
    lines.push('')
  }
  return lines.join('\n')
}

function renderTruth(entries: ProjectNote[]): string {
  const lines: string[] = []
  lines.push('---')
  lines.push('okf_version: "0.3"')
  lines.push('title: 项目真相')
  lines.push('type: truth')
  lines.push(`created: ${today()}`)
  lines.push(`updated: ${today()}`)
  lines.push('---')
  lines.push('')
  lines.push('# 项目真相（TRUTH）')
  lines.push('')
  lines.push('> 项目级不变量：经人工确认的决策与硬约束。本文件由系统维护，人工可直接编辑。')
  lines.push('')
  if (!entries.length) {
    lines.push('（暂无已确认的项目真相）')
    lines.push('')
    return lines.join('\n')
  }
  for (const n of entries) {
    lines.push(`## ${n.fm.title || n.path}`)
    lines.push('')
    lines.push(n.body)
    lines.push('')
    lines.push(`— 来源：${n.path}｜确认于 ${String(n.fm.verified?.[0]?.at || n.updated).slice(0, 10)}`)
    lines.push('')
  }
  return lines.join('\n')
}

/** 重建 INDEX.md（保留文件的唯一写入口） */
export function rebuildProjectIndex(workspace: string): void {
  const root = ensureProjectVault(workspace)
  if (!root) return
  atomicWrite(indexPath(root), renderIndex(listProjectNotes(workspace)))
}

/** 读取 TRUTH.md 正文（不含 frontmatter） */
export function readProjectTruth(workspace: string): string {
  const root = projectMemoryRoot(workspace)
  if (!root || !fs.existsSync(truthPath(root))) return ''
  try {
    const raw = fs.readFileSync(truthPath(root), 'utf-8')
    const m = /^---\r?\n[\s\S]*?\r?\n---\r?\n?([\s\S]*)$/.exec(raw.replace(/\r\n/g, '\n'))
    return (m ? m[1] : raw).trim()
  } catch {
    return ''
  }
}

/** 条目是否处于「当前有效的人工确认」状态（OKF 信任时效：verified.at ≥ generated.at） */
export function isProjectNoteVerified(note: ProjectNote): boolean {
  if (note.fm.review_required) return false
  const genAt = Date.parse(note.fm.generated?.at || '')
  if (!Number.isFinite(genAt)) return false
  return (note.fm.verified || []).some((v) => {
    const at = Date.parse(v.at || '')
    return Number.isFinite(at) && at >= genAt && !!v.by
  })
}

/** 已确认且符合升格条件的条目 */
export function truthEligibleNotes(workspace: string): ProjectNote[] {
  return listProjectNotes(workspace).filter(
    (n) =>
      isProjectNoteVerified(n) &&
      TRUTH_ELIGIBLE_KINDS.includes(n.kind) &&
      n.fm.status !== 'deprecated'
  )
}

/** 重建 TRUTH.md */
export function rebuildProjectTruth(workspace: string): void {
  const root = ensureProjectVault(workspace)
  if (!root) return
  atomicWrite(truthPath(root), renderTruth(truthEligibleNotes(workspace)))
}

/** 追加变更日志（最新在前，格式 ## YYYY-MM-DD） */
export function appendProjectJournal(workspace: string, op: string, detail: string): void {
  const root = ensureProjectVault(workspace)
  if (!root) return
  const d = today()
  let body = ''
  try {
    body = fs.readFileSync(journalPath(root), 'utf-8')
  } catch {
    body = '# 项目记忆变更日志\n\n'
  }
  const entry = `## ${d}\n- ${op}${detail ? `：${detail}` : ''}\n`
  const marker = `## ${d}`
  let next: string
  if (body.includes(marker)) {
    // 同日条目插到该日标题之后（最新在前）
    const idx = body.indexOf(marker)
    const insertAt = idx + marker.length
    next = body.slice(0, insertAt) + '\n' + entry.replace(/^## \d{4}-\d{2}-\d{2}\n/, '') + body.slice(insertAt)
  } else {
    const firstH2 = body.indexOf('\n## ')
    if (firstH2 >= 0) {
      next = body.slice(0, firstH2 + 1) + entry + '\n' + body.slice(firstH2 + 1)
    } else {
      next = `${body.replace(/\s*$/, '')}\n\n${entry}`
    }
  }
  atomicWrite(journalPath(root), next)
}

// ===== 写入（写门同构） =====

export interface WriteProjectNoteInput {
  title: string
  content: string
  kind?: ProjectNoteKind
  description?: string
  tags?: string[]
  /** 是否为待审草稿（AI 写入必须为 true） */
  reviewRequired?: boolean
  /** 确认人（人工确认时传） */
  verifiedBy?: string
}

export interface WriteProjectNoteResult {
  ok: boolean
  path?: string
  created?: boolean
  archived?: string
  promotedToTruth?: boolean
  error?: string
}

/**
 * 写入/更新项目层条目。
 * - AI 写入：reviewRequired 默认 true，条目落在 notes/，不进入 TRUTH.md。
 * - 人工确认：传 verifiedBy，写入 verified 记录；decision/constraint 类自动升格进 TRUTH.md。
 * - 同名条目更新时旧版本归档到 history/（不改写历史）。
 */
export function writeProjectNote(workspace: string, input: WriteProjectNoteInput): WriteProjectNoteResult {
  const root = ensureProjectVault(workspace)
  if (!root) return { ok: false, error: 'workspace 为空' }
  const title = String(input.title || '').trim().slice(0, 160)
  const body = String(input.content || '').trim()
  if (!title) return { ok: false, error: 'title 必填' }
  if (!body) return { ok: false, error: 'content 必填' }
  const existing = listProjectNotes(workspace)
  if (existing.length >= MAX_NOTES) {
    return { ok: false, error: `项目记忆条目已达上限 ${MAX_NOTES} 条，请先合并旧条目` }
  }
  const kind: ProjectNoteKind =
    input.kind && PROJECT_NOTE_KINDS.includes(input.kind) ? input.kind : 'note'
  const slug = safeSlug(title)
  const rel = `notes/${slug}.md`
  const file = path.join(root, rel)
  const now = nowIso()
  const d = today()

  let prev: ProjectNote | null = null
  if (fs.existsSync(file)) {
    try {
      prev = parseNote(rel, fs.readFileSync(file, 'utf-8'))
    } catch {
      prev = null
    }
  }
  let archived: string | undefined
  if (prev && prev.body.trim() !== body) {
    const stamp = now.replace(/[:.]/g, '-')
    const hfile = path.join(historyDir(root), `${slug}.${stamp}.md`)
    try {
      fs.mkdirSync(historyDir(root), { recursive: true })
      fs.copyFileSync(file, hfile)
      archived = path.relative(root, hfile).replace(/\\/g, '/')
    } catch {
      /* 归档失败不阻塞更新 */
    }
  }

  const bodyChanged = !prev || prev.body.trim() !== body
  const fm: OkfFrontmatter = {
    okf_version: '0.3',
    title,
    type: kind,
    description: String(input.description || body.slice(0, 120).replace(/\s+/g, ' ')).trim(),
    created: prev?.fm.created || d,
    updated: d,
    tags: (input.tags || []).map((t) => String(t).trim()).filter(Boolean).slice(0, 12),
    status: 'stable',
    generated: prev?.fm.generated || { by: 'moe/project-memory', at: now },
  }
  if (input.verifiedBy) {
    fm.verified = [{ by: input.verifiedBy, at: now }]
    fm.review_required = false
  } else if (!bodyChanged && prev?.fm.verified?.length) {
    // 正文未变：保留既有人工确认（不重复降级为待审）
    fm.verified = prev.fm.verified
    fm.review_required = false
  } else {
    // 正文变更 → 旧确认失效（fail-closed，与 OKF 信任时效一致）：
    // 保留确认历史，但把 generated.at 推到最新确认之后，使其不再「当前有效」。
    fm.verified = prev?.fm.verified
    fm.review_required = true
    if (fm.verified?.length && fm.generated) {
      const maxVerified = Math.max(
        0,
        ...fm.verified.map((v) => {
          const t = Date.parse(v.at || '')
          return Number.isFinite(t) ? t : 0
        })
      )
      let genAt = Date.parse(fm.generated.at || '') || Date.parse(now)
      if (maxVerified >= genAt) genAt = maxVerified + 1000
      fm.generated = { ...fm.generated, at: new Date(genAt).toISOString().replace(/\.\d{3}Z$/, 'Z') }
    }
  }

  const text = `${stringifyOkfFrontmatter(fm)}\n\n# ${title}\n\n${body.slice(0, MAX_NOTE_CHARS)}\n`
  try {
    atomicWrite(file, text)
  } catch (e) {
    return { ok: false, error: (e as Error).message || String(e) }
  }
  rebuildProjectIndex(workspace)
  appendProjectJournal(workspace, input.verifiedBy ? '人工确认条目' : '写入待审草稿', title)
  let promoted = false
  if (input.verifiedBy) {
    rebuildProjectTruth(workspace)
    promoted = TRUTH_ELIGIBLE_KINDS.includes(kind)
  }
  return { ok: true, path: rel, created: !prev, archived, promotedToTruth: promoted }
}

/** 人工确认一条待审条目（写入 verified；符合条件则升格进 TRUTH.md） */
export function approveProjectNote(
  workspace: string,
  relPath: string,
  by = 'human'
): WriteProjectNoteResult {
  const note = getProjectNote(workspace, relPath)
  if (!note) return { ok: false, error: '条目不存在' }
  const root = projectMemoryRoot(workspace)
  const file = path.join(root, note.path)
  const now = nowIso()
  // 确认时间必须严格晚于 generated.at，否则不算「当前有效确认」
  let genAt = Date.parse(note.fm.generated?.at || '') || Date.parse(now)
  if (genAt >= Date.parse(now)) genAt = Date.parse(now)
  const fm: OkfFrontmatter = {
    ...note.fm,
    updated: today(),
    generated: note.fm.generated ? { ...note.fm.generated, at: new Date(genAt).toISOString().replace(/\.\d{3}Z$/, 'Z') } : { by: 'moe/project-memory', at: now },
    verified: [{ by, at: now }],
    review_required: false,
  }
  const text = `${stringifyOkfFrontmatter(fm)}\n\n# ${fm.title}\n\n${note.body}\n`
  atomicWrite(file, text)
  rebuildProjectIndex(workspace)
  rebuildProjectTruth(workspace)
  appendProjectJournal(workspace, '人工确认条目', fm.title)
  return {
    ok: true,
    path: note.path,
    created: false,
    promotedToTruth: TRUTH_ELIGIBLE_KINDS.includes(note.kind),
  }
}

/** 弃用一条条目（不删历史，转 deprecated 并写 superseded 提示） */
export function deprecateProjectNote(workspace: string, relPath: string, reason = ''): boolean {
  const note = getProjectNote(workspace, relPath)
  if (!note) return false
  const root = projectMemoryRoot(workspace)
  const file = path.join(root, note.path)
  const fm: OkfFrontmatter = { ...note.fm, status: 'deprecated', updated: today() }
  if (reason) fm.description = `${note.fm.description || ''}（已弃用：${reason}）`.trim()
  const text = `${stringifyOkfFrontmatter(fm)}\n\n# ${fm.title}\n\n${note.body}\n`
  atomicWrite(file, text)
  rebuildProjectIndex(workspace)
  rebuildProjectTruth(workspace)
  appendProjectJournal(workspace, '弃用条目', `${fm.title}${reason ? `（${reason}）` : ''}`)
  return true
}

// ===== 检索（BM25，与专家层同参） =====

const BM25_K1 = 1.5
const BM25_B = 0.75
const FIELD_WEIGHT = { title: 3.0, tags: 2.0, headings: 1.5, body: 1.0 }

/** 中文单字 + 二元组 + 拉丁词 */
export function tokenizeProject(text: string): string[] {
  const out: string[] = []
  const low = String(text || '').toLowerCase()
  out.push(...(low.match(/[a-z0-9_]{2,}/g) || []))
  const runs = low.match(/[\u3400-\u9fff]+/g) || []
  for (const run of runs) {
    for (let i = 0; i < run.length; i++) {
      out.push(run[i])
      if (i + 1 < run.length) out.push(run.slice(i, i + 2))
    }
  }
  return out
}

function fieldTokens(note: ProjectNote): Record<keyof typeof FIELD_WEIGHT, string[]> {
  return {
    title: tokenizeProject(note.fm.title || ''),
    tags: tokenizeProject((note.fm.tags || []).join(' ')),
    headings: tokenizeProject(
      note.body
        .split('\n')
        .filter((l) => /^#{1,6}\s+/.test(l))
        .map((l) => l.replace(/^#{1,6}\s+/, ''))
        .join(' ')
    ),
    body: tokenizeProject(note.body),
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
    sum += idf * ((f * (BM25_K1 + 1)) / (f + BM25_K1 * (1 - BM25_B + BM25_B * (field.length / avgLen))))
  }
  return sum
}

/** BM25 检索项目层条目 */
export function searchProjectMemory(workspace: string, query: string, limit = 5): ProjectHit[] {
  const notes = listProjectNotes(workspace)
  if (!notes.length) return []
  const qTerms = [...new Set(tokenizeProject(query))]
  if (!qTerms.length) return []
  const fields = notes.map((note) => ({ note, f: fieldTokens(note) }))
  const avg = new Map<keyof typeof FIELD_WEIGHT, number>()
  for (const key of Object.keys(FIELD_WEIGHT) as Array<keyof typeof FIELD_WEIGHT>) {
    avg.set(key, Math.max(1, fields.reduce((s, x) => s + x.f[key].length, 0) / Math.max(1, fields.length)))
  }
  const n = Math.max(1, fields.length)
  const df = new Map<string, number>()
  for (const { f } of fields) {
    for (const t of new Set([...f.title, ...f.tags, ...f.headings, ...f.body])) df.set(t, (df.get(t) || 0) + 1)
  }
  const hits: ProjectHit[] = []
  for (const { note, f } of fields) {
    let score = 0
    for (const key of Object.keys(FIELD_WEIGHT) as Array<keyof typeof FIELD_WEIGHT>) {
      score += FIELD_WEIGHT[key] * bm25Field(qTerms, f[key], avg.get(key) || 1, df, n)
    }
    // 待审草稿降权：未经确认的结论不应压过已确认事实
    if (note.fm.review_required) score *= 0.6
    if (note.fm.status === 'deprecated') score *= 0.3
    if (score > 0) hits.push({ ...note, score })
  }
  hits.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path))
  return hits.slice(0, Math.max(1, limit))
}

/** 写入前查重：标题二元组重合度 ≥0.6 判 probable */
export function checkProjectDuplicate(
  workspace: string,
  candidateTitle: string
): { status: 'exists' | 'probable' | 'unknown'; match?: ProjectHit } {
  const notes = listProjectNotes(workspace)
  const norm = String(candidateTitle || '').toLowerCase().replace(/\s+/g, '')
  const exact = notes.find((n) => String(n.fm.title || '').toLowerCase().replace(/\s+/g, '') === norm)
  if (exact) return { status: 'exists', match: { ...exact, score: 0 } }
  const cTerms = new Set(tokenizeProject(candidateTitle).filter((t) => t.length >= 2))
  const similar = notes.find((n) => {
    const tTerms = new Set(tokenizeProject(String(n.fm.title || '')).filter((t) => t.length >= 2))
    if (!cTerms.size || !tTerms.size) return false
    let inter = 0
    for (const t of cTerms) if (tTerms.has(t)) inter++
    return inter / Math.min(cTerms.size, tTerms.size) >= 0.6
  })
  if (similar) return { status: 'probable', match: { ...similar, score: 0 } }
  return { status: 'unknown' }
}

// ===== 注入（渐进披露） =====

/** 读取 INDEX.md 锚点（截断到预算内） */
export function readProjectAnchor(workspace: string, maxChars = 1200): string {
  const root = projectMemoryRoot(workspace)
  if (!root || !fs.existsSync(indexPath(root))) return ''
  try {
    const raw = fs.readFileSync(indexPath(root), 'utf-8')
    const m = /^---\r?\n[\s\S]*?\r?\n---\r?\n?([\s\S]*)$/.exec(raw.replace(/\r\n/g, '\n'))
    const body = (m ? m[1] : raw).trim()
    return body.length > maxChars ? body.slice(0, maxChars) + '…' : body
  } catch {
    return ''
  }
}

/**
 * 构建项目层记忆注入块。
 * 层级：TRUTH（项目不变量，永远在最前）→ INDEX 锚点 → BM25 命中。
 */
export function buildProjectInjection(
  workspace: string,
  query: string,
  opts: { budgetChars?: number; maxNotes?: number; includeTruth?: boolean } = {}
): string {
  const root = projectMemoryRoot(workspace)
  if (!root || !fs.existsSync(root)) return ''
  const budget = Math.max(200, opts.budgetChars ?? 2400)
  const parts: string[] = []
  let used = 0

  if (opts.includeTruth !== false) {
    const truth = readProjectTruth(workspace)
    const truthBody = truth.replace(/^#\s+.*$/m, '').trim()
    if (truthBody && !/^（暂无/.test(truthBody)) {
      const head = '### 项目真相（已确认的不变量）'
      const room = budget - used - head.length - 2
      if (room > 120) {
        const cut = truthBody.length > room ? truthBody.slice(0, room) + '…' : truthBody
        parts.push(`${head}\n${cut}`)
        used += head.length + cut.length + 2
      }
    }
  }

  const anchor = readProjectAnchor(workspace, Math.max(0, Math.min(800, budget - used)))
  if (anchor && used + anchor.length < budget) {
    const head = '### 项目记忆索引'
    const room = budget - used - head.length - 2
    if (room > 120) {
      const cut = anchor.length > room ? anchor.slice(0, room) + '…' : anchor
      parts.push(`${head}\n${cut}`)
      used += head.length + cut.length + 2
    }
  }

  const hits = searchProjectMemory(workspace, query, opts.maxNotes ?? 4)
  if (hits.length) {
    const head = '### 相关项目记忆'
    parts.push(head)
    used += head.length + 1
    for (const h of hits) {
      const hHead = `- [${h.fm.title}]（${h.kind}${h.fm.review_required ? '，待审' : ''}）`
      const room = budget - used - hHead.length - 2
      if (room < 80) break
      const body = h.body.length > room ? h.body.slice(0, room) + '…' : h.body
      parts.push(`${hHead}\n${body}`)
      used += hHead.length + body.length + 2
    }
  }

  if (!parts.length) return ''
  return ['## 项目层记忆（这个项目自己的约定与决策）', ...parts].join('\n\n')
}

// ===== 统计 =====

export function projectMemoryStats(workspace: string): ProjectMemoryStats {
  const root = projectMemoryRoot(workspace)
  const notes = listProjectNotes(workspace)
  const exists = !!root && fs.existsSync(root)
  let archived = 0
  if (exists) {
    try {
      archived = fs.readdirSync(historyDir(root)).filter((f) => f.endsWith('.md')).length
    } catch {
      archived = 0
    }
  }
  let journalEntries = 0
  if (exists) {
    try {
      journalEntries = (fs.readFileSync(journalPath(root), 'utf-8').match(/^## \d{4}-\d{2}-\d{2}/gm) || []).length
    } catch {
      journalEntries = 0
    }
  }
  return {
    workspace: workspace || '',
    root,
    exists,
    notes: notes.length,
    pending: notes.filter((n) => !!n.fm.review_required).length,
    verified: notes.filter((n) => isProjectNoteVerified(n)).length,
    truthEntries: truthEligibleNotes(workspace).length,
    archived,
    journalEntries,
  }
}
