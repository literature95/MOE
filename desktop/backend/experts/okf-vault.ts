// OKF v0.3 专家记忆库：严格对齐 knowledge-compiler 的 4 层 vault 拓扑与保留文件约定。
// 专家目录映射：sources/ = raw/（不可变原文），notes/ = AI 草稿协作层，
// wiki/ = 编译知识层（entities/concepts/patterns/synthesis/sources/comparisons），
// index.md / purpose.md / log.md = OKF v0.3 渐进披露入口与只读审计日志，MoE.md = schema 层。
import fs from 'fs'
import path from 'path'
import { getExpertDir, writeTextFile } from './wiki'
import {
  epistemicEdges,
  hasValidHumanVerification,
  okfDate,
  parseOkfNote,
  withOkfExpert,
  writeOkfNoteText,
  type OkfFrontmatter,
  type OkfNote,
  type OkfStatus,
} from './okf-types'

export const OKF_WIKI_DIRS = [
  'entities',
  'concepts',
  'patterns',
  'synthesis',
  'sources',
  'comparisons',
] as const

export const OKF_SECTION_LABEL: Record<string, string> = {
  entities: '实体',
  concepts: '概念',
  patterns: '模式',
  synthesis: '综合',
  sources: '来源摘要',
  comparisons: '对比',
}

const MAX_INDEX_CHARS = 2400
const MAX_LOG_LINES = 200

function walkMarkdown(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name)
    if (ent.isDirectory()) {
      walkMarkdown(full, out)
    } else if (ent.name.endsWith('.md')) {
      out.push(full)
    }
  }
  return out
}

export function ensureOkfVault(expertId: string): void {
  const dir = getExpertDir(expertId)
  fs.mkdirSync(path.join(dir, 'wiki'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'notes'), { recursive: true })
  for (const sub of OKF_WIKI_DIRS) fs.mkdirSync(path.join(dir, 'wiki', sub), { recursive: true })
  const purpose = path.join(dir, 'purpose.md')
  if (!fs.existsSync(purpose)) {
    writeTextFile(
      purpose,
      '# 专家记忆目的与边界\n\n本库记录该专家在长期任务中确认的事实、教训与决策。' +
        'AI 起草的笔记保留 `generated` 且不带 `verified`，须经人工确认才升格为可信知识。' +
        '历史原文与审计日志不可改写，事实更新只收敛到唯一权威页。\n'
    )
  }
  const log = okfNotePath(expertId, 'log.md')
  if (!fs.existsSync(log)) {
    appendOkfLog(expertId, 'init', '初始化 OKF v0.3 专家记忆库')
  }
  rebuildOkfIndexes(expertId)
}

export function okfNotePath(expertId: string, relPath: string): string {
  return path.join(getExpertDir(expertId), relPath.replace(/\\/g, '/').replace(/^\/+/, ''))
}

export function listOkfNotes(expertId: string): OkfNote[] {
  return withOkfExpert(expertId, () => {
    const dir = getExpertDir(expertId)
    const rels: string[] = []
    for (const full of walkMarkdown(path.join(dir, 'wiki'))) {
      const rel = path.relative(dir, full).replace(/\\/g, '/')
      if (rel.endsWith('/index.md')) continue
      // _log.md / _graph.json 是 MoE 内部操作日志与图数据，不是 OKF 笔记
      if (rel === 'wiki/_log.md' || rel === 'wiki/_graph.json') continue
      rels.push(rel)
    }
    for (const full of walkMarkdown(path.join(dir, 'notes'))) {
      const rel = path.relative(dir, full).replace(/\\/g, '/')
      // notes/index.md 与 index-*.md 是 MoE 写门的历史追加日志，不是 OKF 笔记
      if (/^notes\/index(-\d+)?\.md$/.test(rel)) continue
      rels.push(rel)
    }
    rels.sort()
    return rels.map((rel) => parseOkfNote(rel, fs.readFileSync(path.join(dir, rel), 'utf-8')))
  })
}

export function getOkfNote(expertId: string, relPath: string): OkfNote | null {
  const full = okfNotePath(expertId, relPath)
  if (!fs.existsSync(full) || !full.endsWith('.md')) return null
  return withOkfExpert(expertId, () =>
    parseOkfNote(relPath.replace(/\\/g, '/'), fs.readFileSync(full, 'utf-8'))
  )
}

function linkFor(rel: string): string {
  const enc = rel
    .split('/')
    .map((s) => encodeURIComponent(s))
    .join('/')
  return `[${rel.split('/').pop()?.replace(/\.md$/, '') || rel}](${enc})`
}

function renderSectionIndex(expertId: string, section: string): string {
  const notes = listOkfNotes(expertId).filter((n) => n.path.startsWith(`wiki/${section}/`))
  const lines = [`# ${OKF_SECTION_LABEL[section] || section} 索引`, '']
  for (const n of notes) {
    lines.push(`- ${linkFor(path.posix.basename(n.path))} — ${n.fm.description || n.fm.title}`)
  }
  return `${lines.join('\n')}\n`
}

/** 根 index.md（OKF v0.3 §8.1）：~500 token 渐进披露锚点，按类型分表，每行仅链接 + 一句话摘要 */
export function renderOkfRootIndex(expertId: string): string {
  const notes = listOkfNotes(expertId)
  const wikiNotes = notes.filter((n) => n.path.startsWith('wiki/'))
  const draftNotes = notes.filter((n) => n.path.startsWith('notes/'))
  const lines: string[] = [
    '---',
    'okf_version: "0.3"',
    `title: "${getExpertDir(expertId).split(path.sep).pop() || 'Expert'} Knowledge Vault"`,
    'description: "专家记忆库：不可变证据、可溯源笔记与经确认的规则。"',
    '---',
    '',
    '# 专家记忆索引',
    '',
    '- [目的与边界](purpose.md)',
    '- [审计日志](log.md)',
    '',
  ]
  let used = lines.join('\n').length
  for (const section of OKF_WIKI_DIRS) {
    const items = wikiNotes.filter((n) => n.path.startsWith(`wiki/${section}/`))
    if (!items.length) continue
    const head = `## ${OKF_SECTION_LABEL[section] || section}（wiki/${section}/）`
    lines.push(head, '', '| 笔记 | 摘要 |', '| :--- | :--- |')
    used += head.length + 40
    for (const n of items) {
      const desc = (n.fm.description || '').replace(/\|/g, '/').slice(0, 90)
      const row = `| ${linkFor(n.path)} | ${desc} |`
      if (used + row.length > MAX_INDEX_CHARS) break
      lines.push(row)
      used += row.length
    }
    lines.push('')
  }
  if (draftNotes.length) {
    const head = `## 待审草稿（notes/ · ${draftNotes.length} 篇）`
    lines.push(head, '', '| 草稿 | 摘要 |', '| :--- | :--- |')
    for (const n of draftNotes.slice(0, 12)) {
      const desc = (n.fm.description || 'AI 草稿，待人审').replace(/\|/g, '/').slice(0, 80)
      lines.push(`| ${linkFor(n.path)} | ${desc} |`)
    }
    lines.push('')
  }
  if (used > MAX_INDEX_CHARS) {
    lines.push('> 索引按预算截断；使用 vault-query 按字段检索全库。', '')
  }
  return `${lines.join('\n')}\n`
}

/** 给系统提示用的渐进披露锚点（去掉 frontmatter，控制在预算内） */
export function readOkfIndexAnchor(expertId: string, maxChars = 1600): string {
  const full = okfNotePath(expertId, 'index.md')
  if (!fs.existsSync(full)) return ''
  const raw = fs.readFileSync(full, 'utf-8')
  const body = raw.replace(/^---[\s\S]*?---\s*/, '')
  return body.length > maxChars ? `${body.slice(0, maxChars)}\n…（索引已截断）` : body
}

/** 重建根 index.md 与各子目录 index.md（系统确定性维护，不经写门） */
export function rebuildOkfIndexes(expertId: string): void {
  writeTextFile(okfNotePath(expertId, 'index.md'), renderOkfRootIndex(expertId))
  for (const section of OKF_WIKI_DIRS) {
    writeTextFile(
      okfNotePath(expertId, `wiki/${section}/index.md`),
      renderSectionIndex(expertId, section)
    )
  }
}

/** 追加 OKF 审计日志（OKF v0.3 §9）：无 frontmatter，## YYYY-MM-DD 最新在前，历史条目永不修改 */
export function appendOkfLog(expertId: string, op: string, detail: string): void {
  const full = okfNotePath(expertId, 'log.md')
  const today = okfDate().slice(0, 10)
  const prev = fs.existsSync(full) ? fs.readFileSync(full, 'utf-8').trim() : ''
  const entry = `- **${op}** | ${detail.replace(/\n/g, ' ').trim()}`
  let next: string
  if (prev.startsWith(`## ${today}`)) {
    const rest = prev.slice(`## ${today}`.length)
    next = `## ${today}\n${entry}\n${rest}`
  } else {
    next = `## ${today}\n${entry}\n\n${prev}`
  }
  const lines = next.split('\n')
  if (lines.length > MAX_LOG_LINES) {
    next = lines.slice(0, MAX_LOG_LINES).join('\n')
  }
  writeTextFile(full, `${next.trim()}\n`)
}

export interface SaveOkfNoteInput {
  relPath: string
  title: string
  body: string
  type?: string
  description?: string
  tags?: string[]
  status?: OkfStatus
  superseded_by?: string
  stale_after?: string
  sources?: OkfFrontmatter['sources']
  aliases?: string[]
  authorship?: 'AI' | 'human'
  epistemic?: Partial<Record<string, string[]>>
}

/** 写入 OKF 笔记：确定性维护索引、审计日志与双向链接；正文变更自动令旧 verified 失效 */
export function saveOkfNote(expertId: string, input: SaveOkfNoteInput): OkfNote {
  ensureOkfVault(expertId)
  const prev = getOkfNote(expertId, input.relPath)
  const now = okfDate()
  const fm: OkfFrontmatter = {
    title: input.title,
    type: input.type || (input.relPath.includes('/concepts/') ? 'concept' : 'note'),
    description: input.description || input.body.replace(/[#*`>\n]/g, ' ').trim().slice(0, 140),
    created: prev?.fm.created || now.slice(0, 10),
    updated: now.slice(0, 10),
    tags: input.tags || [],
    status: input.status || 'draft',
    ...(input.superseded_by ? { superseded_by: input.superseded_by } : {}),
    ...(input.stale_after ? { stale_after: input.stale_after } : {}),
    sources: input.sources || [],
    aliases: input.aliases || [],
    authorship: input.authorship || 'AI',
  }
  if (fm.authorship === 'AI') {
    fm.ai_role = 'DRAFT'
    fm.read_status = 'UNREAD'
    fm.review_required = true
  }
  for (const [k, v] of Object.entries(input.epistemic || {})) {
    if (v?.length) fm[`x-kc-${k}`] = v
  }
  // 保留此前人工确认记录及其 generated 锚点；正文变更时由 writeOkfNoteText bump generated.at 使旧 verified 失效
  if (prev?.fm.verified?.length) {
    fm.verified = prev.fm.verified
    if (prev.fm.generated) fm.generated = prev.fm.generated
  }
  writeOkfNoteText(expertId, input.relPath, fm, input.body)
  maintainBacklinks(expertId, input.relPath, input.body)
  rebuildOkfIndexes(expertId)
  appendOkfLog(expertId, prev ? 'correct' : 'ingest', `${prev ? '更新' : '新增'} ${input.relPath}：${input.title}`)
  return getOkfNote(expertId, input.relPath)!
}

/** 双向链接维护：目标笔记引用源笔记，避免单向孤岛（对齐 OKF 意图图连通性要求） */
function maintainBacklinks(expertId: string, relPath: string, body: string): void {
  const links = withOkfExpert(expertId, () => {
    const baseDir = path.posix.dirname(relPath)
    const out = new Set<string>()
    const re = /\[\[([^\[\]|\n]{1,512})(?:\|[^\[\]\n]{1,512})?\]\]/g
    let m: RegExpExecArray | null
    while ((m = re.exec(body))) {
      const target = m[1].trim().replace(/\.md$/, '')
      const withExt = `${target}.md`
      const cand = target.includes('/')
        ? path.posix.normalize(path.posix.join(baseDir, withExt))
        : [
            `wiki/entities/${withExt}`,
            `wiki/concepts/${withExt}`,
            `wiki/patterns/${withExt}`,
            `wiki/synthesis/${withExt}`,
            `wiki/sources/${withExt}`,
            `notes/${withExt}`,
          ].find((p) => fs.existsSync(okfNotePath(expertId, p)))
      if (cand && cand !== relPath && fs.existsSync(okfNotePath(expertId, cand))) out.add(cand)
    }
    return [...out]
  })
  for (const target of links) {
    const note = getOkfNote(expertId, target)
    if (!note || note.body.includes(`](${relPath})`) || note.body.includes(`[[${relPath}`)) continue
    const back = `\n\n相关：${linkFor(relPath)}\n`
    writeTextFile(okfNotePath(expertId, target), `${note.body}${back}`)
  }
}

/** 人工确认笔记（对齐 vault-lint --approve-human）：仅写入 verified，不改正文 */
export function approveOkfHuman(expertId: string, relPath: string, by = 'human'): OkfNote | null {
  const note = getOkfNote(expertId, relPath)
  if (!note) return null
  const fm: OkfFrontmatter = {
    ...note.fm,
    status: note.fm.status === 'draft' ? 'stable' : note.fm.status,
    review_required: false,
    read_status: 'READ',
    verified: [...(note.fm.verified || []), { by, at: okfDate() }],
  }
  writeOkfNoteText(expertId, relPath, fm, note.body)
  rebuildOkfIndexes(expertId)
  appendOkfLog(expertId, 'approve-human', `${relPath} · 人工确认`)
  return getOkfNote(expertId, relPath)
}

export function okfVaultStats(expertId: string): {
  notes: number
  wiki: number
  drafts: number
  verified: number
  edges: number
  stale: number
} {
  const all = listOkfNotes(expertId)
  const now = Date.now()
  return {
    notes: all.length,
    wiki: all.filter((n) => n.path.startsWith('wiki/')).length,
    drafts: all.filter((n) => n.fm.review_required).length,
    verified: all.filter((n) => hasValidHumanVerification(n.fm)).length,
    edges: all.reduce((acc, n) => acc + epistemicEdges(n).length, 0),
    stale: all.filter((n) => {
      const t = Date.parse(n.fm.stale_after || '')
      return Number.isFinite(t) && t < now
    }).length,
  }
}
