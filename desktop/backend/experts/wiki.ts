// 专家知识底座存储层（对齐 weiwenlan/llm-wiki 的 sources → notes → wiki → schema 四层模型）
// 目录：~/.moe/experts/<id>/
//   sources/             原始证据层：只读不可变，manifest.json 记录每份证据的 SHA-256
//   notes/               协作层：AI 起草 / 经验复盘笔记，带 provenance frontmatter，待人审
//   wiki/                知识层：concepts/ entities/ comparisons/ 编译知识页 + index.md / _log.md / _graph.json
//   MoE.md            schema 层核心手册（角色归 schema，仅人工指令可写，常驻注入）
//   schema/              expert.json（档案元数据 + prompt_hash）与 profile.json（目录角色与写门规则）
//   governance/          治理数据：audit.json、proposals.json、usage.json（使用记录）
//   index.json           ERM KeyStore：只存检索入口，绝不存正文、不碰知识文件
// 本文件只负责物理读写与旧布局迁移；业务写入必须经过 write-gate.ts 的写时门控。
import crypto from 'crypto'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { readJson, writeJson } from '../store/io'
import { loadAllSkills } from '../skills/manager'
import {
  parseFrontmatter,
  provenanceToMeta,
  readProvenance,
  serializeFrontmatter,
  type Provenance,
} from './provenance'
import { buildWikiGraphData, renderWikiIndexMarkdown, slugifyWiki } from './wiki-graph'
import { migrateKnowledgeLayout, needsLayoutMigration } from './wiki-migrate'
import { ensureMoeFoundation } from './foundation'

export const MAX_HISTORY = 5
export const MAX_SOURCE_CHARS = 80000
export const MAX_LOG_LINES = 300

export type ExpertWikiKind = 'concept' | 'entity' | 'comparison'
export type VaultRole = 'sources' | 'notes' | 'wiki' | 'schema'

export const WIKI_KIND_DIRS: Record<ExpertWikiKind, string> = {
  concept: 'concepts',
  entity: 'entities',
  comparison: 'comparisons',
}

export interface SourceManifestEntry {
  sha256: string
  chars: number
  addedAt: string
}

export interface SourcesManifest {
  version: number
  updatedAt: string
  files: Record<string, SourceManifestEntry>
}

export interface ExpertSourceFile {
  path: string
  chars: number
  sha256?: string
  addedAt?: string
}

export interface ExpertKnowledgeDoc {
  path: string
  layer: 'notes' | 'wiki'
  slug: string
  title: string
  body: string
  kind: ExpertWikiKind
  provenance: Provenance
  updatedAt: string
}

export interface ExpertKnowledgeSnapshot {
  layout: string[]
  core: string
  coreChars: number
  coreHash: string
  sources: ExpertSourceFile[]
  manifest: string
  notes: ExpertKnowledgeDoc[]
  pages: ExpertKnowledgeDoc[]
  indexMd: string
  logMd: string
  graphJson: string
  schema: Record<string, unknown>
  profileRules: Record<string, unknown>
  /** schema/skills.json：人工挂载的补充技能清单（与 llm-wiki 协作层共同组成完整专家） */
  supplementSkills: string[]
}

export { slugifyWiki }

export function getExpertsDir(): string {
  return process.env.MOE_EXPERTS_DIR || path.join(os.homedir(), '.moe', 'experts')
}

export function safeExpertId(id: string): string {
  return String(id || '').replace(/[^A-Za-z0-9_-]/g, '')
}

export function getExpertDir(id: string): string {
  return path.join(getExpertsDir(), safeExpertId(id))
}

export function hashText(text: string): string {
  return crypto.createHash('sha256').update(String(text || '')).digest('hex')
}

function legacyFile(id: string): string {
  return path.join(getExpertsDir(), `${safeExpertId(id)}.json`)
}
function legacyUsageFile(id: string): string {
  return path.join(getExpertsDir(), `${safeExpertId(id)}.usage.json`)
}
function schemaFile(id: string): string {
  return path.join(getExpertDir(id), 'schema', 'expert.json')
}
export const CORE_MANUAL_FILENAME = 'MoE.md'
export const LEGACY_CORE_MANUAL_FILENAME = 'CLAUDE.md'

function coreFile(id: string): string {
  return path.join(getExpertDir(id), CORE_MANUAL_FILENAME)
}

/** 旧名 CLAUDE.md 自动改名为 MoE.md（若 MoE.md 尚不存在则迁移过去；两者都在时以 MoE.md 为准） */
export function ensureCoreManualFile(id: string): void {
  const target = coreFile(id)
  const legacy = path.join(getExpertDir(id), LEGACY_CORE_MANUAL_FILENAME)
  if (!fs.existsSync(target) && fs.existsSync(legacy)) {
    ensureExpertDirs(id)
    writeTextFile(target, readTextFile(legacy))
    try {
      fs.unlinkSync(legacy)
    } catch {
      /* 忽略删除失败 */
    }
  }
}

/** 读取 schema/skills.json 中登记的补充技能名（去重、字符串化） */
export function readExpertSupplementSkills(id: string): string[] {
  const raw = readJson<unknown>(path.join(getExpertDir(id), 'schema', 'skills.json'), null)
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as { skills?: unknown }).skills)
      ? ((raw as { skills: unknown[] }).skills)
      : []
  const out: string[] = []
  for (const item of list) {
    const s = String(item || '').trim()
    if (s && !out.includes(s)) out.push(s)
  }
  return out
}
function sourcesManifestFile(id: string): string {
  return path.join(getExpertDir(id), 'sources', 'manifest.json')
}

export function writeTextFile(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = path.join(path.dirname(file), '.' + path.basename(file) + '.' + Date.now() + '.tmp')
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

function readTextFile(file: string): string {
  try {
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : ''
  } catch {
    return ''
  }
}
export function readExpertText(file: string): string {
  return readTextFile(file)
}

export const DEFAULT_PROFILE_RULES = {
  version: 1,
  roles: {
    'sources/': 'sources',
    'notes/': 'notes',
    'wiki/': 'wiki',
    'schema/': 'schema',
    'MoE.md': 'schema',
  },
  writeGate: {
    sourcesImmutable: true,
    schemaHumanOnly: true,
    aiEvidenceRequired: true,
    aiReviewRequired: true,
    hybridNeverDowngrade: true,
  },
}

/** 目录角色解析（NFC 归一化 + 前缀匹配）：未声明路径返回 null（门控拒写） */
export function resolveVaultRole(relPath: string): VaultRole | null {
  const norm = String(relPath || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/^\.\//, '')
    .normalize('NFC')
  const lower = norm.toLowerCase()
  if (lower === 'moe.md' || lower === 'claude.md') return 'schema'
  if (lower.startsWith('schema/')) return 'schema'
  if (lower.startsWith('sources/')) return 'sources'
  if (lower.startsWith('notes/')) return 'notes'
  // OKF v0.3 保留文件：根 index.md / log.md / purpose.md 与 wiki 保留索引均由系统确定性重建
  if (lower === 'index.md' || lower === 'log.md' || lower === 'purpose.md') return 'wiki'
  if (lower === 'wiki/index.md' || lower === 'wiki/_log.md' || lower === 'wiki/_graph.json') {
    return 'schema'
  }
  if (lower.startsWith('wiki/')) return 'wiki'
  return null
}

export function ensureExpertDirs(id: string): void {
  const dir = getExpertDir(id)
  for (const sub of [
    'schema',
    'governance',
    'sources',
    'notes',
    path.join('wiki', 'concepts'),
    path.join('wiki', 'entities'),
    path.join('wiki', 'comparisons'),
  ]) {
    fs.mkdirSync(path.join(dir, sub), { recursive: true })
  }
  const pf = path.join(dir, 'schema', 'profile.json')
  if (!fs.existsSync(pf)) writeJson(pf, DEFAULT_PROFILE_RULES)
}

export function readExpertProfile(id: string): import('./manager').ExpertProfile | null {
  const safe = safeExpertId(id)
  if (!safe) return null
  const sf = schemaFile(safe)
  if (!fs.existsSync(sf)) {
    try {
      migrateLegacyExpert(safe)
    } catch {
      /* 迁移失败尝试只读 */
    }
  }
  if (fs.existsSync(sf)) {
    if (needsLayoutMigration(safe)) {
      try {
        migrateKnowledgeLayout(safe)
      } catch {
        /* 不阻断读取 */
      }
    }
    const meta = readJson<Record<string, unknown> | null>(sf, null)
    if (!meta || typeof meta.id !== 'string') return null
    ensureCoreManualFile(safe)
    const { prompt_hash: _h, prompt_chars: _c, ...rest } = meta
    const core = readTextFile(coreFile(safe))
    return { ...(rest as unknown as import('./manager').ExpertProfile), prompt: core }
  }
  const legacy = readJson<import('./manager').ExpertProfile | null>(legacyFile(safe), null)
  return legacy && typeof legacy.prompt === 'string' ? legacy : null
}

export function writeExpertProfile(
  profile: import('./manager').ExpertProfile,
  opts?: { keepLegacy?: boolean }
): void {
  const safe = safeExpertId(profile.id)
  if (!safe) return
  ensureExpertDirs(safe)
  const { prompt: rawPrompt, ...meta } = profile
  const prompt = ensureMoeFoundation(rawPrompt)
  writeJson(schemaFile(safe), {
    ...meta,
    prompt_hash: hashText(prompt),
    prompt_chars: prompt.length,
  })
  writeTextFile(coreFile(safe), prompt)
  syncSourcesManifest(safe)
  try {
    if (fs.existsSync(legacyFile(safe))) fs.unlinkSync(legacyFile(safe))
  } catch {
    /* 忽略 */
  }
}

function backfillSources(profile: import('./manager').ExpertProfile): void {
  try {
    if (profile.sourceSkill) {
      const skill = loadAllSkills().find(
        (x) => x.name === profile.sourceSkill || path.basename(x.sourceDir || '') === profile.sourceSkill
      )
      if (skill && skill.instructions) {
        writeSource(profile.id, 'skill.md', String(skill.instructions))
        return
      }
    }
    if (profile.description) writeSource(profile.id, 'role.md', `# ${profile.name}\n\n${profile.description}`)
  } catch {
    /* 回填失败不影响读取 */
  }
}

export function migrateLegacyExpert(id: string): void {
  const safe = safeExpertId(id)
  if (!safe) return
  const legacy = legacyFile(safe)
  const sf = schemaFile(safe)
  if (!fs.existsSync(legacy)) return
  const p = readJson<import('./manager').ExpertProfile | null>(legacy, null)
  if (!p || typeof p.prompt !== 'string') return
  if (!fs.existsSync(sf)) writeExpertProfile(p, { keepLegacy: true })
  backfillSources(readExpertProfile(safe) || p)
  try {
    fs.unlinkSync(legacy)
  } catch {
    /* 忽略 */
  }
  const lu = legacyUsageFile(safe)
  if (fs.existsSync(lu)) {
    moveFileSafe(lu, path.join(getExpertDir(safe), 'governance', 'usage.json'))
  }
}

export function listExpertProfiles(): import('./manager').ExpertProfile[] {
  const dir = getExpertsDir()
  if (!fs.existsSync(dir)) return []
  const byId = new Map<string, import('./manager').ExpertProfile>()
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      const p = readExpertProfile(entry.name)
      if (p && typeof p.id === 'string' && typeof p.prompt === 'string') byId.set(p.id, p)
    } else if (entry.isFile() && entry.name.endsWith('.json') && !entry.name.endsWith('.usage.json')) {
      const p = readJson<import('./manager').ExpertProfile | null>(path.join(dir, entry.name), null)
      if (!p || typeof p.id !== 'string' || typeof p.prompt !== 'string') continue
      try {
        migrateLegacyExpert(p.id)
      } catch {
        /* 用旧内容 */
      }
      const fresh = readExpertProfile(p.id) || p
      if (!byId.has(fresh.id)) byId.set(fresh.id, fresh)
    }
  }
  return [...byId.values()].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
}

export function removeExpertDir(id: string): boolean {
  const safe = safeExpertId(id)
  if (!safe) return false
  const dir = getExpertDir(safe)
  let existed = false
  if (fs.existsSync(dir)) {
    fs.rmSync(dir, { recursive: true, force: true })
    existed = true
  }
  for (const f of [legacyFile(safe), legacyUsageFile(safe)]) {
    if (fs.existsSync(f)) {
      try {
        fs.unlinkSync(f)
        existed = true
      } catch {
        /* 忽略 */
      }
    }
  }
  return existed
}

export function commitPromptChange(
  expertId: string,
  prompt: string,
  note: string
): import('./manager').ExpertProfile | null {
  const expert = readExpertProfile(expertId)
  if (!expert) return null
  const finalPrompt = ensureMoeFoundation(prompt)
  if (finalPrompt === expert.prompt) return expert
  const now = new Date().toISOString()
  const next = {
    ...expert,
    prompt: finalPrompt,
    version: expert.version + 1,
    updatedAt: now,
    promptNote: note,
    history: [
      ...(expert.history || []),
      { version: expert.version, at: expert.updatedAt, note: expert.promptNote, prompt: expert.prompt },
    ].slice(-MAX_HISTORY),
  }
  writeExpertProfile(next)
  appendWikiLog(expertId, 'core', `人工更新核心手册 MoE.md → v${next.version}（${note}）`)
  return next
}

// ===== sources/ 原始证据层与 SHA-256 manifest =====

function safeRelPath(relPath: string, fallback = 'source.md'): string {
  const rel = String(relPath || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .split('/')
    .filter((seg) => seg && seg !== '.' && seg !== '..')
    .map((seg) => seg.replace(/[^A-Za-z0-9._一-龥-]/g, '_'))
    .join('/')
  return rel || fallback
}

function toSourceRel(relPath: string): string {
  let rel = String(relPath || '').replace(/\\/g, '/').replace(/^sources\//, '')
  if (rel.startsWith('raw/')) rel = rel.slice(4)
  if (rel.startsWith('articles/')) rel = rel.slice('articles/'.length)
  return safeRelPath(rel)
}

function sourceAbs(id: string, relInSources: string): string {
  return path.join(getExpertDir(id), 'sources', safeRelPath(relInSources))
}

export function readSourcesManifest(id: string): SourcesManifest {
  const raw = readJson<SourcesManifest | null>(sourcesManifestFile(id), null)
  return {
    version: raw?.version || 1,
    updatedAt: raw?.updatedAt || '',
    files: raw?.files && typeof raw.files === 'object' ? raw.files : {},
  }
}

function writeSourcesManifest(id: string, files: Record<string, SourceManifestEntry>): void {
  writeJson(sourcesManifestFile(id), { version: 1, updatedAt: new Date().toISOString(), files })
}

/** 同步 manifest：只补录新出现的证据文件；已登记条目的 hash 默认不动（留给体检检出篡改） */
export function syncSourcesManifest(
  id: string,
  opts?: { updateHashes?: boolean }
): Record<string, SourceManifestEntry> {
  ensureExpertDirs(id)
  const prev = readSourcesManifest(id).files
  const next: Record<string, SourceManifestEntry> = {}
  const now = new Date().toISOString()
  const base = path.join(getExpertDir(id), 'sources')
  const walk = (cur: string): void => {
    if (!fs.existsSync(cur)) return
    for (const e of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, e.name)
      if (e.isDirectory()) walk(full)
      else if (e.isFile()) {
        const rel = path.relative(base, full).replace(/\\/g, '/')
        if (rel === 'manifest.json' || rel === 'usage.json') continue
        const text = readTextFile(full)
        const sha = hashText(text)
        const old = prev[rel]
        next[rel] = {
          sha256: opts?.updateHashes || !old?.sha256 ? sha : old.sha256,
          chars: text.length,
          addedAt: old?.addedAt || now,
        }
      }
    }
  }
  walk(base)
  writeSourcesManifest(id, next)
  return next
}

/** 系统登记原始证据（迁移/技能内化初始落盘用）；用户录入新证据走 putImmutableSource */
export function writeSource(id: string, relPath: string, text: string): void {
  ensureExpertDirs(id)
  const rel = toSourceRel(relPath)
  const clipped = String(text || '').slice(0, MAX_SOURCE_CHARS)
  writeTextFile(sourceAbs(id, rel), clipped)
  const files = readSourcesManifest(id).files
  files[rel] = {
    sha256: hashText(clipped),
    chars: clipped.length,
    addedAt: files[rel]?.addedAt || new Date().toISOString(),
  }
  writeSourcesManifest(id, files)
}

/** 写入不可变证据：同名同内容幂等复用；同名不同内容另存新文件名，绝不覆盖原件 */
export function putImmutableSource(
  id: string,
  name: string,
  text: string
): { rel: string; chars: number } {
  ensureExpertDirs(id)
  const content = String(text || '').slice(0, MAX_SOURCE_CHARS)
  let clean = path.basename(toSourceRel(name || 'material.md'))
  if (!/\.(md|markdown|txt|json)$/i.test(clean)) clean = `${clean}.md`
  let candidate = clean
  let n = 2
  while (fs.existsSync(sourceAbs(id, candidate))) {
    const existing = readTextFile(sourceAbs(id, candidate))
    if (hashText(existing) === hashText(content)) {
      syncSourcesManifest(id)
      return { rel: candidate, chars: content.length }
    }
    candidate = clean.replace(/(\.[a-z0-9]+)?$/i, `-${n}$1`)
    n++
  }
  writeTextFile(sourceAbs(id, candidate), content)
  const files = readSourcesManifest(id).files
  files[candidate] = { sha256: hashText(content), chars: content.length, addedAt: new Date().toISOString() }
  writeSourcesManifest(id, files)
  return { rel: candidate, chars: content.length }
}

export const putImmutableRaw = putImmutableSource

export function readSource(id: string, relPath: string): string {
  const rel = toSourceRel(relPath)
  const direct = readTextFile(sourceAbs(id, rel))
  if (direct) return direct
  return readTextFile(path.join(getExpertDir(id), 'raw', 'articles', safeRelPath(rel)))
}

export function listSources(id: string): ExpertSourceFile[] {
  const files = readSourcesManifest(id).files
  const out: ExpertSourceFile[] = []
  const base = path.join(getExpertDir(id), 'sources')
  const walk = (cur: string): void => {
    if (!fs.existsSync(cur)) return
    for (const e of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, e.name)
      if (e.isDirectory()) walk(full)
      else if (e.isFile()) {
        const rel = path.relative(base, full).replace(/\\/g, '/')
        if (rel === 'manifest.json' || rel === 'usage.json') continue
        const text = readTextFile(full)
        out.push({ path: rel, chars: text.length, sha256: files[rel]?.sha256, addedAt: files[rel]?.addedAt })
      }
    }
  }
  walk(base)
  return out.sort((a, b) => a.path.localeCompare(b.path))
}

// ===== notes / wiki 文档读取与物理写入（业务写入必须走 write-gate.ts） =====

function isWikiKind(v: unknown): v is ExpertWikiKind {
  return v === 'concept' || v === 'entity' || v === 'comparison'
}

function safeSlug(slug: string): string {
  return slugifyWiki(String(slug || '').replace(/\.md$/, ''))
}

export function noteRelPath(slug: string): string {
  return `notes/${safeSlug(slug)}.md`
}

export function wikiRelPath(kind: ExpertWikiKind, slug: string): string {
  return `wiki/${WIKI_KIND_DIRS[kind]}/${safeSlug(slug)}.md`
}

function parseDocFile(id: string, relPath: string, layer: 'notes' | 'wiki'): ExpertKnowledgeDoc | null {
  const full = path.join(getExpertDir(id), safeRelPath(relPath))
  const raw = readTextFile(full)
  if (!raw) return null
  const { meta, body: withTitle } = parseFrontmatter(raw)
  const cleanText = withTitle.replace(/^\s+/, '')
  const m = cleanText.match(/^#\s+(.+)$/m)
  const slug = path.basename(relPath, '.md')
  const title = m ? m[1].trim() : slug
  const body = cleanText.replace(/^#\s+.+\r?\n?/, '').trim()
  let updatedAt = new Date().toISOString()
  try {
    updatedAt = fs.statSync(full).mtime.toISOString()
  } catch {
    /* 兜底 */
  }
  const kindRaw = meta.kind
  const dirName = relPath.split('/')[2] || ''
  const kind: ExpertWikiKind = isWikiKind(kindRaw)
    ? kindRaw
    : dirName === 'entities'
      ? 'entity'
      : dirName === 'comparisons'
        ? 'comparison'
        : 'concept'
  return {
    path: relPath,
    layer,
    slug,
    title,
    body,
    kind,
    provenance: readProvenance(meta),
    updatedAt,
  }
}

export function listNoteDocs(id: string): ExpertKnowledgeDoc[] {
  const dir = path.join(getExpertDir(id), 'notes')
  if (!fs.existsSync(dir)) return []
  const out: ExpertKnowledgeDoc[] = []
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.md')) continue
    // index.md / index-*.md 是 write-gate 的复盘追加日志，不是知识笔记
    if (/^index(-\d+)?\.md$/.test(f)) continue
    const doc = parseDocFile(id, `notes/${f}`, 'notes')
    if (doc) out.push(doc)
  }
  return out.sort((a, b) => a.slug.localeCompare(b.slug))
}

export function listWikiDocs(id: string): ExpertKnowledgeDoc[] {
  const out: ExpertKnowledgeDoc[] = []
  for (const kind of ['concept', 'entity', 'comparison'] as ExpertWikiKind[]) {
    const dir = path.join(getExpertDir(id), 'wiki', WIKI_KIND_DIRS[kind])
    if (!fs.existsSync(dir)) continue
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.md')) continue
      // index.md 是目录索引（OKF v0.3 §8），不是知识页
      if (f === 'index.md') continue
      const doc = parseDocFile(id, `wiki/${WIKI_KIND_DIRS[kind]}/${f}`, 'wiki')
      if (doc) out.push(doc)
    }
  }
  return out.sort((a, b) => a.kind.localeCompare(b.kind) || a.slug.localeCompare(b.slug))
}

export function listKnowledgeDocs(id: string): ExpertKnowledgeDoc[] {
  return [...listNoteDocs(id), ...listWikiDocs(id)]
}

export function getKnowledgeDoc(id: string, relPath: string): ExpertKnowledgeDoc | null {
  const norm = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '')
  if (norm.startsWith('notes/')) {
    if (!/^notes\/[^/]+\.md$/.test(norm)) return null
    return parseDocFile(id, norm, 'notes')
  }
  if (norm.startsWith('wiki/')) {
    const parts = norm.split('/')
    if (parts.length !== 3 || !parts[2].endsWith('.md')) return null
    const kind =
      parts[1] === 'concepts'
        ? 'concept'
        : parts[1] === 'entities'
          ? 'entity'
          : parts[1] === 'comparisons'
            ? 'comparison'
            : null
    if (!kind) return null
    return parseDocFile(id, norm, 'wiki')
  }
  return null
}

/** 物理写入（不带门控）：仅由 write-gate 在通过门控后调用 */
export function writeDocToDisk(
  id: string,
  relPath: string,
  title: string,
  body: string,
  provenance: Provenance,
  kind?: ExpertWikiKind
): ExpertKnowledgeDoc {
  ensureExpertDirs(id)
  const meta: Record<string, unknown> = { ...provenanceToMeta(provenance) }
  if (kind && resolveVaultRole(relPath) === 'wiki') meta.kind = kind
  const cleanTitle = String(title || path.basename(relPath, '.md')).replace(/\n/g, ' ').trim()
  writeTextFile(
    path.join(getExpertDir(id), safeRelPath(relPath)),
    `${serializeFrontmatter(meta)}\n\n# ${cleanTitle}\n\n${String(body || '').trim()}\n`
  )
  const doc = getKnowledgeDoc(id, relPath)
  if (!doc) throw new Error(`写入后无法读取文档：${relPath}`)
  return doc
}

export function deleteDocFromDisk(id: string, relPath: string): boolean {
  const doc = getKnowledgeDoc(id, relPath)
  if (!doc) return false
  fs.unlinkSync(path.join(getExpertDir(id), doc.path))
  return true
}

export function listNotes(id: string): Array<{ name: string; text: string; path: string; provenance: Provenance }> {
  return listNoteDocs(id).map((d) => ({ name: d.slug, text: d.body, path: d.path, provenance: d.provenance }))
}

export function listWikiPages(id: string): ExpertKnowledgeDoc[] {
  return listWikiDocs(id)
}

export function getWikiPage(id: string, slug: string): ExpertKnowledgeDoc | null {
  return listWikiDocs(id).find((d) => d.slug === slug || d.title === slug) || null
}

/** 事务操作日志（对齐 llm-wiki operations.md：## [iso] operation | id + Summary + Files） */
export function appendWikiLog(id: string, action: string, detail: string, files?: string[]): void {
  const file = path.join(getExpertDir(id), 'wiki', '_log.md')
  const prev = readTextFile(file).replace(/\s+$/, '')
  const block = [
    `## [${new Date().toISOString()}] ${action} | op-${Date.now().toString(36)}`,
    `**Summary:** ${String(detail || '').slice(0, 300)}`,
    `**Files:** ${(files || []).join(', ') || '-'}`,
  ].join('\n')
  const text = (prev ? prev + '\n\n' : '') + block + '\n'
  const lines = text.split('\n')
  writeTextFile(file, lines.length > MAX_LOG_LINES * 2 ? lines.slice(-MAX_LOG_LINES * 2).join('\n') : text)
}

export function readCore(id: string): string {
  ensureCoreManualFile(id)
  return readTextFile(coreFile(id))
}

export function rebuildWikiMeta(id: string): void {
  const expert = readExpertProfile(id)
  const docs = listKnowledgeDocs(id)
  const groupOf = (d: ExpertKnowledgeDoc): string =>
    d.layer === 'notes' ? 'notes/' : `wiki/${WIKI_KIND_DIRS[d.kind]}/`
  const items = docs.map((d) => ({
    path: d.path,
    title: d.title,
    body: d.body,
    group: groupOf(d),
    pending: d.provenance.review_required,
  }))
  const dir = path.join(getExpertDir(id), 'wiki')
  writeTextFile(path.join(dir, 'index.md'), renderWikiIndexMarkdown(expert?.name || id, id, items))
  writeTextFile(
    path.join(dir, '_graph.json'),
    JSON.stringify(buildWikiGraphData(expert?.name || id, id, expert?.prompt || '', items), null, 2)
  )
}

export { migrateKnowledgeLayout }

function moveFileSafe(src: string, dst: string): void {
  if (!fs.existsSync(src)) return
  writeTextFile(dst, readTextFile(src))
  try {
    fs.unlinkSync(src)
  } catch {
    /* 忽略 */
  }
}

export function knowledgeSnapshot(id: string): ExpertKnowledgeSnapshot | null {
  const profile = readExpertProfile(id)
  if (!profile) return null
  ensureExpertDirs(id)
  let sources = listSources(id)
  if (!sources.length) {
    backfillSources(profile)
    sources = listSources(id)
    syncSourcesManifest(id)
  }
  const dir = getExpertDir(id)
  if (!fs.existsSync(path.join(dir, 'wiki', 'index.md'))) rebuildWikiMeta(id)
  const core = profile.prompt || ''
  const { prompt: _p, history: _h, ...schema } = profile
  return {
    layout: [
      'sources/（原始证据，只读，SHA-256 manifest 锁定）',
      'notes/（协作层：AI 起草与复盘，人工修订/确认）',
      'wiki/（编译知识：concepts / entities / comparisons）',
      'schema/（角色 profile 与核心规则 MoE.md）',
    ],
    core,
    coreChars: core.length,
    coreHash: hashText(core),
    sources,
    manifest: readTextFile(sourcesManifestFile(id)) || '{}',
    notes: listNoteDocs(id),
    pages: listWikiDocs(id),
    indexMd: readTextFile(path.join(dir, 'wiki', 'index.md')),
    logMd: readTextFile(path.join(dir, 'wiki', '_log.md')),
    graphJson: readTextFile(path.join(dir, 'wiki', '_graph.json')) || '{}',
    schema: { ...schema, historyCount: (profile.history || []).length },
    profileRules: {
      ...DEFAULT_PROFILE_RULES,
      ...(readJson(path.join(dir, 'schema', 'profile.json'), DEFAULT_PROFILE_RULES) as Record<string, unknown>),
      roles: { ...DEFAULT_PROFILE_RULES.roles },
    },
    supplementSkills: readExpertSupplementSkills(id),
  }
}
