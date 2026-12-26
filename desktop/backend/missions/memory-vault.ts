// 任务记忆库（参考 knowledge-compiler 的 OKF Markdown 知识库思路）：
// - 每个任务一个 Markdown vault：notes/<slug>.md（带 frontmatter），另有 journal 进展日志
// - 零索引 BM25 检索：按当前目标/里程碑查询，按字符预算注入提示词，避免把全部历史塞进 16K 上下文
// - correct：更新当前真相前把旧版本归档到 history/，不改写历史
// - lint：检查空笔记、超长笔记、失效的 [[链接]]
import fs from 'fs'
import path from 'path'
import { sanitizeSessionId } from '../store/io'
import { getMissionsDir } from './store'
import { currentMilestone } from './milestones'
import type { Mission } from './types'

export type VaultKind = 'fact' | 'preference' | 'lesson' | 'decision' | 'journal' | 'note'

export interface VaultNote {
  slug: string
  title: string
  kind: VaultKind
  tags: string[]
  body: string
  created: string
  updated: string
}

export interface VaultHit extends VaultNote {
  score: number
}

const MAX_NOTE_CHARS = 8000
const MAX_JOURNAL_CHARS = 6000
const MAX_NOTES = 200
const VALID_KINDS: VaultKind[] = ['fact', 'preference', 'lesson', 'decision', 'journal', 'note']

export function vaultDir(missionId: string): string {
  return path.join(getMissionsDir(), 'vaults', sanitizeSessionId(missionId))
}

function notesDir(missionId: string): string {
  return path.join(vaultDir(missionId), 'notes')
}

function historyDir(missionId: string): string {
  return path.join(vaultDir(missionId), 'history')
}

function safeSlug(title: string): string {
  const base = title
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  return base || `note-${Date.now().toString(36)}`
}

function parseNote(slug: string, raw: string): VaultNote {
  const note: VaultNote = {
    slug,
    title: slug,
    kind: 'note',
    tags: [],
    body: raw.trim(),
    created: '',
    updated: '',
  }
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(raw)
  if (!m) return note
  const meta = m[1]
  note.body = raw.slice(m[0].length).trim()
  for (const line of meta.split(/\r?\n/)) {
    const i = line.indexOf(':')
    if (i <= 0) continue
    const key = line.slice(0, i).trim()
    const val = line.slice(i + 1).trim()
    if (key === 'title') note.title = val || note.title
    else if (key === 'kind') note.kind = (VALID_KINDS.includes(val as VaultKind) ? val : 'note') as VaultKind
    else if (key === 'created') note.created = val
    else if (key === 'updated') note.updated = val
    else if (key === 'tags') {
      note.tags = val
        .split(/[,，]/)
        .map((t) => t.trim())
        .filter(Boolean)
    }
  }
  return note
}

function renderNote(n: VaultNote): string {
  const tags = n.tags.length ? n.tags.join(', ') : ''
  return [
    '---',
    `title: ${n.title}`,
    `kind: ${n.kind}`,
    `tags: ${tags}`,
    `created: ${n.created}`,
    `updated: ${n.updated}`,
    '---',
    '',
    n.body,
    '',
  ].join('\n')
}

/** 列出记忆库全部笔记（按 updated 倒序） */
export function listVaultNotes(missionId: string): VaultNote[] {
  const dir = notesDir(missionId)
  if (!fs.existsSync(dir)) return []
  const out: VaultNote[] = []
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.md')) continue
    const slug = name.slice(0, -3)
    try {
      out.push(parseNote(slug, fs.readFileSync(path.join(dir, name), 'utf-8')))
    } catch (_e) {
      /* 跳过坏文件 */
    }
  }
  out.sort((a, b) => String(b.updated).localeCompare(String(a.updated)))
  return out
}

export interface WriteNoteInput {
  title: string
  content: string
  kind?: VaultKind
  tags?: string[]
}

export interface WriteNoteResult {
  ok: boolean
  slug?: string
  created?: boolean
  archived?: string
  error?: string
}

/** 写入/更新笔记：同名笔记更新当前真相，旧版本先归档到 history/（不改写历史） */
export function writeVaultNote(missionId: string, input: WriteNoteInput): WriteNoteResult {
  const title = String(input.title || '').trim().slice(0, 120)
  const body = String(input.content || '').trim()
  if (!title) return { ok: false, error: 'title 必填' }
  if (!body) return { ok: false, error: 'content 必填' }
  if (listVaultNotes(missionId).length >= MAX_NOTES) {
    return { ok: false, error: `记忆库笔记已达上限 ${MAX_NOTES} 篇，请先用 recall 确认或合并旧笔记` }
  }
  const dir = notesDir(missionId)
  fs.mkdirSync(dir, { recursive: true })
  const slug = safeSlug(title)
  const file = path.join(dir, `${slug}.md`)
  const now = new Date().toISOString()
  const kind: VaultKind = input.kind && VALID_KINDS.includes(input.kind) ? input.kind : 'note'
  const tags = (input.tags || []).map((t) => String(t).trim()).filter(Boolean).slice(0, 12)
  let created = true
  let archived: string | undefined
  let createdAt = now
  if (fs.existsSync(file)) {
    const old = parseNote(slug, fs.readFileSync(file, 'utf-8'))
    created = false
    createdAt = old.created || now
    if (old.body.trim() !== body || old.title !== title) {
      const hdir = historyDir(missionId)
      fs.mkdirSync(hdir, { recursive: true })
      const stamp = now.replace(/[:.]/g, '-')
      const hfile = path.join(hdir, `${slug}.${stamp}.md`)
      try {
        fs.writeFileSync(hfile, fs.readFileSync(file, 'utf-8'), 'utf-8')
        archived = path.relative(vaultDir(missionId), hfile).replace(/\\/g, '/')
      } catch (_e) {
        /* 归档失败不阻塞更新 */
      }
    }
  }
  const note: VaultNote = {
    slug,
    title,
    kind,
    tags,
    body: body.slice(0, MAX_NOTE_CHARS),
    created: createdAt,
    updated: now,
  }
  try {
    fs.writeFileSync(file, renderNote(note), 'utf-8')
  } catch (e) {
    return { ok: false, error: (e as Error).message || String(e) }
  }
  return { ok: true, slug, created, archived }
}

// ===== 零索引 BM25 检索 =====

function tokenize(text: string): string[] {
  const s = String(text || '').toLowerCase()
  const out: string[] = []
  const latin = s.match(/[a-z0-9_]{2,}/g) || []
  out.push(...latin)
  // 中文：单字 + 相邻二元组，兼顾短查询与词序
  const cjkRuns = s.match(/[\u3400-\u9fff]+/g) || []
  for (const run of cjkRuns) {
    for (let i = 0; i < run.length; i++) {
      out.push(run[i])
      if (i + 1 < run.length) out.push(run.slice(i, i + 2))
    }
  }
  return out
}

/** BM25 排序（k1=1.5, b=0.75）；笔记量小，直接全量打分，无需建索引 */
export function searchVault(missionId: string, query: string, limit = 5): VaultHit[] {
  const notes = listVaultNotes(missionId)
  if (!notes.length) return []
  const qTokens = [...new Set(tokenize(query))]
  if (!qTokens.length) return []
  const docs = notes.map((n) => ({ n, tokens: tokenize(`${n.title} ${n.tags.join(' ')} ${n.body}`) }))
  const avgLen = docs.reduce((a, d) => a + d.tokens.length, 0) / docs.length || 1
  const df = new Map<string, number>()
  for (const d of docs) {
    for (const t of new Set(d.tokens)) df.set(t, (df.get(t) || 0) + 1)
  }
  const N = docs.length
  const k1 = 1.5
  const b = 0.75
  const hits: VaultHit[] = []
  for (const d of docs) {
    const tf = new Map<string, number>()
    for (const t of d.tokens) tf.set(t, (tf.get(t) || 0) + 1)
    let score = 0
    for (const q of qTokens) {
      const f = tf.get(q) || 0
      if (!f) continue
      const n = df.get(q) || 0
      const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5))
      score += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * d.tokens.length) / avgLen)))
    }
    // 标题/标签命中加权
    const titleTokens = new Set(tokenize(`${d.n.title} ${d.n.tags.join(' ')}`))
    for (const q of qTokens) if (titleTokens.has(q)) score *= 1.15
    if (score > 0) hits.push({ ...d.n, score })
  }
  hits.sort((x, y) => y.score - x.score)
  return hits.slice(0, Math.max(1, limit))
}

/** 按字符预算检索并拼成提示词块（无命中返回空串） */
export function retrieveVaultBlock(
  missionId: string,
  query: string,
  opts: { maxNotes?: number; maxChars?: number } = {}
): string {
  const maxNotes = opts.maxNotes ?? 4
  const maxChars = opts.maxChars ?? 2400
  const hits = searchVault(missionId, query, maxNotes)
  if (!hits.length) return ''
  const parts: string[] = []
  let used = 0
  for (const h of hits) {
    const head = `### ${h.title}（${h.kind}${h.tags.length ? ` · ${h.tags.join('/')}` : ''}）`
    const room = maxChars - used - head.length - 2
    if (room < 80) break
    const body = h.body.length > room ? h.body.slice(0, room) + '…' : h.body
    parts.push(`${head}\n${body}`)
    used += head.length + body.length + 2
  }
  return parts.join('\n\n')
}

/** 任务记忆库注入块：查询词 = 目标 + 当前里程碑（验收标准） */
export function formatVaultBlock(mission: Mission): string {
  const cur = currentMilestone(mission)
  const query = [mission.objective, cur?.label || '', cur?.acceptance || '', mission.title || ''].join(' ')
  const block = retrieveVaultBlock(mission.id, query)
  if (!block) return ''
  return [
    '## 任务记忆库（Markdown 笔记 · BM25 检索命中）',
    block,
    '以上是按当前目标检索到的长期记忆。写入新事实/决策/教训用 mission_update(action=remember, key=标题, value=内容, kind=fact|preference|lesson|decision)；需要更多历史用 mission_update(action=recall, text=查询词)。',
  ].join('\n')
}

// ===== 进展日志（自动追加、限长，充当跨轮长期记忆） =====

export function appendJournal(missionId: string, entry: string): void {
  const text = String(entry || '').trim()
  if (!text) return
  const dir = notesDir(missionId)
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'journal.md')
  const now = new Date().toISOString()
  let prev = ''
  let createdAt = now
  if (fs.existsSync(file)) {
    try {
      const old = parseNote('journal', fs.readFileSync(file, 'utf-8'))
      prev = old.body
      createdAt = old.created || now
    } catch (_e) {
      prev = ''
    }
  }
  let body = `${prev}\n- [${now.slice(5, 16).replace('T', ' ')}] ${text.replace(/\s+/g, ' ').slice(0, 500)}`.trim()
  if (body.length > MAX_JOURNAL_CHARS) body = body.slice(body.length - MAX_JOURNAL_CHARS)
  const note: VaultNote = {
    slug: 'journal',
    title: '进展日志',
    kind: 'journal',
    tags: ['journal'],
    body,
    created: createdAt,
    updated: now,
  }
  try {
    fs.writeFileSync(file, renderNote(note), 'utf-8')
  } catch (_e) {
    /* 日志写入失败不影响主流程 */
  }
}

// ===== lint：记忆库体检 =====

export interface VaultLintIssue {
  slug: string
  issue: string
}

export function lintVault(missionId: string): VaultLintIssue[] {
  const notes = listVaultNotes(missionId)
  const titles = new Set(notes.map((n) => n.title))
  const issues: VaultLintIssue[] = []
  const seen = new Set<string>()
  for (const n of notes) {
    if (!n.body.trim()) issues.push({ slug: n.slug, issue: '空笔记：正文为空' })
    if (n.body.length > MAX_NOTE_CHARS) issues.push({ slug: n.slug, issue: `超长笔记：${n.body.length} 字（建议拆分）` })
    if (seen.has(n.title)) issues.push({ slug: n.slug, issue: `标题重复：${n.title}` })
    seen.add(n.title)
    for (const m of n.body.matchAll(/\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/g)) {
      const link = m[1].trim()
      if (!titles.has(link) && !notes.some((x) => x.slug === safeSlug(link))) {
        issues.push({ slug: n.slug, issue: `失效链接：[[${link}]]` })
      }
    }
  }
  return issues
}

export interface VaultStats {
  notes: number
  chars: number
  journalEntries: number
  updatedAt: string
}

export function vaultStats(missionId: string): VaultStats {
  const notes = listVaultNotes(missionId)
  const journal = notes.find((n) => n.slug === 'journal')
  return {
    notes: notes.length,
    chars: notes.reduce((a, n) => a + n.body.length, 0),
    journalEntries: journal ? journal.body.split('\n').filter((l) => l.trim().startsWith('- ')).length : 0,
    updatedAt: notes[0]?.updated || '',
  }
}
