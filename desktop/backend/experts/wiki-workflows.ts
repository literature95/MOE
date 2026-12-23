// llm-wiki 单向流向工作流（内置 TypeScript 实现，无 Python 依赖）：
//   ingest      写不可变 sources/ 原始证据（登记 SHA-256）→ 只生成 notes/ 协作笔记草稿（review_required: true，绝不直写 wiki）
//   compile     编译已人工确认（review_required=false）的 notes → wiki/concepts 等知识页（AI 编译产物再次标 review_required）
//   update      补齐尚未生成笔记的 sources 笔记草稿 + 把明确的使用复盘信号沉淀到 notes/lessons.md
//   healthcheck llm-wiki lint：错误码阻断（SOURCE_HASH_MISMATCH / INVALID_PROVENANCE 等）与警告码（REVIEW_REQUIRED 等）；
//               repair 只重建目录/图谱/KeyStore、补登未登记新证据、从正文已有引用补齐真实存在的 sources 溯源，绝不篡改原件或改写已登记 hash
import fs from 'fs'
import path from 'path'
import { readJson } from '../store/io'
import { appendExpertAudit, verifyExpertIntegrity } from './governance'
import { evolveExpertIndex, readExpertIndex } from './index-evolution'
import { parseFrontmatter, validateProvenance } from './provenance'
import { runExpertLLM, type ExpertLLMConfig } from './manager'
import { listExpertUsage } from './training'
import { appendNoteLines, saveKnowledgeDocGated } from './write-gate'
import {
  appendWikiLog,
  getExpertDir,
  getKnowledgeDoc,
  hashText,
  listKnowledgeDocs,
  listNoteDocs,
  listSources,
  listWikiDocs,
  noteRelPath,
  putImmutableSource,
  readCore,
  readExpertProfile,
  readExpertText,
  readSource,
  readSourcesManifest,
  rebuildWikiMeta,
  slugifyWiki,
  syncSourcesManifest,
  wikiRelPath,
  writeDocToDisk,
  type ExpertWikiKind,
} from './wiki'

const KIND_SET = new Set<string>(['concept', 'entity', 'comparison'])
const MAX_LLM_NOTES = 8

export interface IngestNoteItem {
  path: string
  slug: string
  title: string
}

export interface IngestRawResult {
  sourcePath: string
  rawPath: string
  chars: number
  notes: IngestNoteItem[]
  usedLLM: boolean
}

function hasLLM(llm?: ExpertLLMConfig, useLLM?: boolean): boolean {
  return useLLM !== false && !!llm?.provider && !!llm?.model
}

function baseName(rel: string): string {
  const file = rel.split('/').pop() || rel
  return file.replace(/\.(md|markdown|txt|json)$/i, '') || 'material'
}

function extractMarkedTerms(text: string): string[] {
  const out: string[] = []
  for (const re of [/\*\*([^*\n]{2,16})\*\*/g, /`([^`\n]{2,16})`/g, /[「『]([^」』\n]{2,12})[」』]/g]) {
    for (const m of text.matchAll(re)) {
      const t = m[1].trim()
      if (t && !out.some((x) => x.toLowerCase() === t.toLowerCase()) && !/[，。：；、\s]{2,}/.test(t)) {
        out.push(t)
      }
    }
  }
  return out.slice(0, 12)
}

function deterministicSummary(text: string): { summary: string; points: string[]; terms: string[] } {
  const paras = text
    .split(/\n\s*\n/)
    .map((p) => p.replace(/^#+\s*/, '').replace(/\s+/g, ' ').trim())
    .filter((p) => p.length >= 12 && !p.startsWith('---'))
  const summary = (paras[0] || text.replace(/\s+/g, ' ').trim()).slice(0, 260)
  return { summary, points: paras.slice(1, 7).map((p) => p.slice(0, 120)), terms: extractMarkedTerms(text.slice(0, 40000)) }
}

function parseLlmNotes(raw: string): Array<{ kind: ExpertWikiKind; title: string; body: string }> {
  const out: Array<{ kind: ExpertWikiKind; title: string; body: string }> = []
  const re = /===NOTE\|([^\n=]+)===\s*\n([\s\S]*?)(?====NOTE\||$)/g
  for (const m of raw.matchAll(re)) {
    const title = m[1].trim().slice(0, 60)
    const body = m[2].trim()
    if (title && body && !out.some((p) => p.title === title)) {
      out.push({ kind: 'concept', title, body: body.slice(0, 12000) })
    }
    if (out.length >= MAX_LLM_NOTES) break
  }
  return out
}

async function runExpertLLMSafe(llm: ExpertLLMConfig | undefined, user: string): Promise<string> {
  return runExpertLLM(llm, '你是严谨的知识整理员，擅长把原始证据整理为可追溯的协作笔记草稿。', user, 12000)
}

async function summarizeSourceIntoNotes(
  expertId: string,
  sourceRel: string,
  text: string,
  opts?: { llm?: ExpertLLMConfig; useLLM?: boolean }
): Promise<{ notes: IngestNoteItem[]; usedLLM: boolean }> {
  if (hasLLM(opts?.llm, opts?.useLLM)) {
    const sourcePath = `sources/${sourceRel}`
    const existingNotes = listNoteDocs(expertId)
    const notes: IngestNoteItem[] = []
    try {
      const raw = await runExpertLLMSafe(
        opts?.llm,
        `请为专家「${readExpertProfile(expertId)?.name || ''}」把原始材料整理成协作层 notes 草稿。\n` +
          `原始证据：${sourcePath}\n已有笔记：${existingNotes.map((n) => n.title).slice(0, 30).join('、') || '（无）'}\n\n` +
          '按以下格式输出笔记草稿（不要输出其它解释）：\n===NOTE|笔记标题===\n正文（markdown，提炼事实、方法与关键概念，不得臆造材料外事实）\n' +
          `\n\n【原始材料】\n${text.slice(0, 24000)}`
      )
      const parsed = parseLlmNotes(raw)
      if (parsed.length) {
        const citation = `> 证据来源：\`${sourcePath}\`（${text.length} 字）`
        for (const p of parsed) {
          const matched = existingNotes.find((n) => n.title === p.title)
          const slug = matched?.slug || slugifyWiki(p.title)
          const targetPath = noteRelPath(slug)
          const prev = getKnowledgeDoc(expertId, targetPath)
          if (prev && prev.provenance.review_required === false) {
            notes.push({ path: prev.path, slug: prev.slug, title: prev.title })
            continue
          }
          const doc = saveKnowledgeDocGated(expertId, {
            path: targetPath,
            layer: 'notes',
            title: p.title,
            body: `${citation}\n\n${p.body}`,
            actor: 'auto',
            evidence: [sourcePath],
          })
          notes.push({ path: doc.path, slug: doc.slug, title: doc.title })
        }
        return { notes, usedLLM: true }
      }
    } catch {
      /* LLM 失败退回确定性笔记 */
    }
  }
  // 确定性路径（同步无 LLM，保持纯函数式落盘）
  const sourcePath = `sources/${sourceRel}`
  const name = baseName(sourceRel)
  const sum = deterministicSummary(text)
  const slug = slugifyWiki(name)
  const body = [
    `> 证据来源：\`${sourcePath}\`（${text.length} 字，SHA-256 已登记于 sources/manifest.json）`,
    '',
    '## 摘要',
    sum.summary || '（无摘要）',
    ...(sum.points.length ? ['', '## 要点', ...sum.points.map((p) => `- ${p}`)] : []),
    ...(sum.terms.length ? ['', '## 关键术语', ...sum.terms.map((t) => `- **${t}**`)] : []),
    '',
    '> 本页为 AI 整理的协作笔记草稿，人工确认评审后才可编译进 wiki/。',
  ].join('\n')
  const targetPath = noteRelPath(slug)
  const prev = getKnowledgeDoc(expertId, targetPath)
  const doc =
    prev && prev.provenance.review_required === false
      ? prev
      : saveKnowledgeDocGated(expertId, {
          path: targetPath,
          layer: 'notes',
          title: `${name} · 材料笔记`,
          body,
          actor: 'auto',
          evidence: [sourcePath],
        })
  return { notes: [{ path: doc.path, slug: doc.slug, title: doc.title }], usedLLM: false }
}

function unsummarizedSources(expertId: string): Array<{ path: string }> {
  const cited = new Set<string>()
  for (const n of listNoteDocs(expertId)) {
    for (const s of n.provenance.sources) cited.add(s)
  }
  return listSources(expertId)
    .filter((s) => !cited.has(`sources/${s.path}`))
    .map((s) => ({ path: s.path }))
}

export async function ingestExpertRaw(
  expertId: string,
  input: { name?: string; content: string; folder?: string; llm?: ExpertLLMConfig; useLLM?: boolean }
): Promise<IngestRawResult> {
  if (!readExpertProfile(expertId)) throw new Error(`未找到专家：${expertId}`)
  const content = String(input.content || '').trim()
  if (!content) throw new Error('录入内容不能为空')
  const src = putImmutableSource(expertId, input.name || 'material.md', content)
  const text = readSource(expertId, src.rel) || content
  const r = await summarizeSourceIntoNotes(expertId, src.rel, text, {
    llm: input.llm,
    useLLM: input.useLLM,
  })
  const sourcePath = `sources/${src.rel}`
  appendWikiLog(expertId, 'ingest', `登记不可变证据 ${sourcePath} → 协作笔记草稿 ${r.notes.length} 篇`, [
    sourcePath,
    ...r.notes.map((n) => n.path),
  ])
  appendExpertAudit(expertId, {
    actor: 'human',
    action: 'wiki:ingest',
    detail: `${sourcePath} → notes/ ${r.notes.map((n) => n.title).join('、')}`,
  })
  return { sourcePath, rawPath: sourcePath, chars: src.chars, notes: r.notes, usedLLM: r.usedLLM }
}

export interface CompileNotesResult {
  compiled: string[]
  skippedUnreviewed: string[]
}

/** 编译已确认笔记（review_required === false）→ wiki/ 编译知识层；未确认笔记一律跳过 */
export function compileExpertNotesToWiki(
  expertId: string,
  opts?: { paths?: string[]; actor?: 'auto' | 'human' }
): CompileNotesResult {
  if (!readExpertProfile(expertId)) throw new Error(`未找到专家：${expertId}`)
  const filter = opts?.paths?.length ? new Set(opts.paths.map(String)) : null
  const compiled: string[] = []
  const skippedUnreviewed: string[] = []

  for (const note of listNoteDocs(expertId)) {
    if (filter && !filter.has(note.path) && !filter.has(note.slug)) continue
    if (note.provenance.review_required) {
      skippedUnreviewed.push(note.path)
      continue
    }
    const kind: ExpertWikiKind = KIND_SET.has(note.kind) ? note.kind : 'concept'
    const targetPath = wikiRelPath(kind, note.slug)
    const evidenceRefs = [...new Set([note.path, ...note.provenance.sources])]
    const body = [
      `> 编译自协作笔记 \`${note.path}\`（已人工确认）`,
      ...(note.provenance.sources.length
        ? [`> 溯源证据：${note.provenance.sources.map((s) => `\`${s}\``).join('、')}`]
        : []),
      '',
      note.body,
    ].join('\n')
    const prevWiki = getKnowledgeDoc(expertId, targetPath)
    if (note.body.trim().length >= 20 && prevWiki && prevWiki.body.includes(note.body.trim().slice(0, 60))) continue
    const doc = saveKnowledgeDocGated(expertId, {
      path: targetPath,
      layer: 'wiki',
      kind,
      slug: note.slug,
      title: note.title,
      body,
      actor: opts?.actor === 'human' ? 'human' : 'auto',
      evidence: evidenceRefs,
    })
    compiled.push(doc.path)
  }
  if (compiled.length || skippedUnreviewed.length) {
    appendExpertAudit(expertId, {
      actor: opts?.actor === 'human' ? 'human' : 'auto',
      action: 'wiki:compile',
      detail: `编译进 wiki ${compiled.length} 页，跳过未确认笔记 ${skippedUnreviewed.length} 篇`,
    })
  }
  return { compiled, skippedUnreviewed }
}

export async function updateExpertWiki(
  expertId: string,
  opts?: { llm?: ExpertLLMConfig; useLLM?: boolean; note?: string }
): Promise<{ ingested: number; lessonsAdded: number; notesWritten: string[]; pagesWritten: string[]; usedLLM: boolean }> {
  if (!readExpertProfile(expertId)) throw new Error(`未找到专家：${expertId}`)
  const missing = unsummarizedSources(expertId)
  const notesWritten: string[] = []
  let ingested = 0
  let usedLLM = false
  for (const item of missing.slice(0, 10)) {
    const text = readSource(expertId, item.path)
    if (!text.trim()) continue
    try {
      const r = await summarizeSourceIntoNotes(expertId, item.path, text, {
        llm: opts?.llm,
        useLLM: opts?.useLLM,
      })
      ingested++
      if (r.usedLLM) usedLLM = true
      notesWritten.push(...r.notes.map((n) => n.title))
    } catch {
      /* 审核锁或门控拒绝时跳过单份材料 */
    }
  }

  const usage = listExpertUsage(expertId, 20).filter(
    (u) => u.feedback || u.outcome === 'fail' || u.outcome === 'corrected'
  )
  let lessonsAdded = 0
  if (usage.length) {
    const lines = usage.map((u) => {
      const sig = u.feedback ? u.feedback.trim() : u.outcome === 'fail' ? '避免重蹈失败输出' : '按纠正意见调整'
      return `${sig.slice(0, 80)}（场景：${u.input.slice(0, 30).replace(/\n/g, ' ')}）`
    })
    try {
      lessonsAdded = appendNoteLines(expertId, 'lessons', lines, {
        actor: 'auto',
        evidence: ['governance/usage.json'],
      })
      if (lessonsAdded > 0) notesWritten.push('使用复盘教训')
    } catch {
      /* 审核锁开启时自动复盘不强行写入 */
    }
  }

  appendWikiLog(expertId, 'update', `${opts?.note || '手动更新'}：补齐 ${ingested} 份证据笔记，新增 ${lessonsAdded} 条复盘`)
  return { ingested, lessonsAdded, notesWritten, pagesWritten: notesWritten, usedLLM }
}

export interface WikiHealthIssue {
  level: 'error' | 'warn'
  code: string
  detail: string
}

export interface WikiHealthResult {
  ok: boolean
  repaired: boolean
  issues: WikiHealthIssue[]
  stats: {
    sources: number
    raw: number
    notes: number
    pages: number
    concepts: number
    entities: number
    comparisons: number
    pendingReview: number
    nodes: number
    edges: number
  }
}

function readGraphCounts(id: string): { nodes: number; edges: number } {
  const file = path.join(getExpertDir(id), 'wiki', '_graph.json')
  const g = readJson<{ nodes?: unknown[]; edges?: unknown[] } | null>(file, null)
  return { nodes: g?.nodes?.length || 0, edges: g?.edges?.length || 0 }
}

function runChecks(expertId: string): WikiHealthIssue[] {
  const issues: WikiHealthIssue[] = []
  const dir = getExpertDir(expertId)
  if (!readCore(expertId).trim()) {
    issues.push({ level: 'error', code: 'EMPTY_CORE', detail: 'CLAUDE.md 为空：schema 核心规则不能为空' })
  }
  for (const msg of verifyExpertIntegrity(expertId).issues) {
    issues.push({ level: 'error', code: 'INTEGRITY_DRIFT', detail: msg })
  }

  // sources SHA-256 manifest 校验：篡改或原件丢失是 error，repair 绝不改 hash 掩盖
  const manifest = readSourcesManifest(expertId).files
  const sourceFiles = listSources(expertId)
  const onDisk = new Set(sourceFiles.map((s) => s.path))
  for (const s of sourceFiles) {
    const entry = manifest[s.path]
    if (!entry) {
      issues.push({ level: 'warn', code: 'SOURCE_UNREGISTERED', detail: `证据未登记 manifest：sources/${s.path}` })
      continue
    }
    const actual = hashText(readSource(expertId, s.path))
    if (actual !== entry.sha256) {
      issues.push({
        level: 'error',
        code: 'SOURCE_HASH_MISMATCH',
        detail: `原始证据 sources/${s.path} 哈希与 manifest 不一致（疑似被篡改或误改）`,
      })
    }
  }
  for (const rel of Object.keys(manifest)) {
    if (!onDisk.has(rel)) {
      issues.push({ level: 'error', code: 'SOURCE_HASH_MISMATCH', detail: `manifest 已登记的证据丢失：sources/${rel}` })
    }
  }

  const docs = listKnowledgeDocs(expertId)
  const uns = unsummarizedSources(expertId)
  if (uns.length) {
    issues.push({
      level: 'warn',
      code: 'SOURCE_UNSUMMARIZED',
      detail: `${uns.length} 份 sources/ 证据还没有协作笔记（如 sources/${uns[0].path}）`,
    })
  }

  const names = new Set<string>(['claude', 'claude.md'])
  for (const d of docs) {
    names.add(d.title.toLowerCase())
    names.add(d.slug.toLowerCase())
    names.add(d.path.toLowerCase())
  }

  for (const d of docs) {
    const raw = readExpertText(path.join(dir, d.path))
    const { meta } = parseFrontmatter(raw)
    if (!meta.authorship) {
      issues.push({ level: 'error', code: 'MISSING_FRONTMATTER', detail: `${d.path} 缺少 provenance frontmatter` })
    } else {
      if ((meta.authorship === 'AI' || meta.authorship === 'HYBRID') && !meta.read_status) {
        issues.push({ level: 'error', code: 'MISSING_READ_STATUS', detail: `${d.path} 缺少 read_status` })
      }
      const perr = validateProvenance(meta)
      if (perr) issues.push({ level: 'error', code: 'INVALID_PROVENANCE', detail: `${d.path}：${perr}` })
    }
    if (d.provenance.review_required) {
      issues.push({
        level: 'warn',
        code: 'REVIEW_REQUIRED',
        detail: `${d.path} 等待人工确认（review_required: true）`,
      })
    }
    if (d.provenance.authorship !== 'HUMAN' && d.provenance.sources.length === 0) {
      issues.push({ level: 'warn', code: 'EVIDENCE_MISSING', detail: `${d.path} 未记录溯源证据 sources` })
    }
    const broken = new Set<string>()
    for (const m of d.body.matchAll(/\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g)) {
      if (!names.has(m[1].trim().toLowerCase())) broken.add(m[1].trim())
    }
    for (const b of broken) {
      issues.push({ level: 'warn', code: 'BROKEN_WIKILINK', detail: `${d.path} 失效双链：[[${b}]]` })
    }
  }

  const entries = readExpertIndex(expertId).entries || {}
  const docPaths = new Set(docs.map((d) => d.path))
  for (const w of listWikiDocs(expertId)) {
    if (!entries[w.path]) {
      issues.push({ level: 'warn', code: 'UNINDEXED_WIKI_PAGE', detail: `wiki 页面未进入 KeyStore：${w.path}` })
    }
    const linked = docs.some((other) => other.path !== w.path && (other.body.includes(w.title) || other.body.includes(w.slug)))
    if (!linked && !(w.title.length >= 2 && readCore(expertId).includes(w.title))) {
      issues.push({ level: 'warn', code: 'ORPHAN_WIKI_PAGE', detail: `孤立 wiki 页（暂无其它文档或手册引用）：${w.path}` })
    }
  }
  const staleKeys = Object.keys(entries).filter((k) => !docPaths.has(k))
  if (staleKeys.length) {
    issues.push({
      level: 'warn',
      code: 'KEYSTORE_DRIFT',
      detail: `KeyStore 存在指向已删除文档的条目：${staleKeys.slice(0, 3).join('、')}`,
    })
  }
  if (!readExpertText(path.join(dir, 'wiki', '_log.md')).trim()) {
    issues.push({ level: 'warn', code: 'OPERATION_LOG_MISSING', detail: 'wiki/_log.md 操作日志缺失' })
  }
  return issues
}

export function healthcheckExpertWiki(expertId: string, opts?: { repair?: boolean }): WikiHealthResult {
  if (!readExpertProfile(expertId)) throw new Error(`未找到专家：${expertId}`)
  const repair = !!opts?.repair
  if (repair) {
    // 安全修复：只补登未登记的新证据（syncSourcesManifest 不覆盖旧 hash），重建目录/图谱/KeyStore
    syncSourcesManifest(expertId)
    // 旧迁移文档缺 provenance.sources 时，仅从正文引用推断且目标真实存在于 sources/ 才补齐；保留原 review_required
    for (const doc of listKnowledgeDocs(expertId)) {
      if (doc.provenance.sources.length > 0) continue
      const evidence: string[] = []
      for (const m of doc.body.matchAll(/(?:raw\/(?:articles|papers|assets)\/|sources\/)([^\s/()（）"'`>\]，。、【】]+\.[a-zA-Z0-9]+)/g)) {
        const base = m[1].split('/').pop() || ''
        const rel = `sources/${base}`
        if (base && fs.existsSync(path.join(getExpertDir(expertId), rel)) && !evidence.includes(rel)) evidence.push(rel)
      }
      if (evidence.length) {
        writeDocToDisk(expertId, doc.path, doc.title, doc.body, { ...doc.provenance, sources: evidence }, doc.kind)
      }
    }
    rebuildWikiMeta(expertId)
    evolveExpertIndex(expertId, { audit: false })
    if (!readExpertText(path.join(getExpertDir(expertId), 'wiki', '_log.md')).trim()) {
      appendWikiLog(expertId, 'healthcheck', '体检修复：重建 index.md / _graph.json 并同步 KeyStore')
    }
  }
  const issues = runChecks(expertId)
  const pages = listWikiDocs(expertId)
  const notes = listNoteDocs(expertId)
  const count = (k: ExpertWikiKind): number => pages.filter((p) => p.kind === k).length
  const g = readGraphCounts(expertId)
  if (repair) {
    appendExpertAudit(expertId, {
      actor: 'human',
      action: 'wiki:healthcheck',
      detail: `体检修复（剩余错误 ${issues.filter((i) => i.level === 'error').length} / 警告 ${issues.filter((i) => i.level === 'warn').length}）`,
    })
  }
  const sourcesCount = listSources(expertId).length
  return {
    ok: !issues.some((i) => i.level === 'error'),
    repaired: repair,
    issues,
    stats: {
      sources: sourcesCount,
      raw: sourcesCount,
      notes: notes.length,
      pages: pages.length,
      concepts: count('concept'),
      entities: count('entity'),
      comparisons: count('comparison'),
      pendingReview: [...notes, ...pages].filter((d) => d.provenance.review_required).length,
      nodes: g.nodes,
      edges: g.edges,
    },
  }
}
