// 专家目录历史布局迁移 → weiwenlan/llm-wiki 四层协作模型（sources/ notes/ wiki/ schema/ + MoE.md）
// 只在物理层搬移与补齐 frontmatter，不做任何语义改写；迁移后由 manifest 锁定 sources 的 SHA-256。
import fs from 'fs'
import path from 'path'
import { readJson, writeJson } from '../store/io'
import { newAiProvenance, parseFrontmatter, readProvenance } from './provenance'
import {
  DEFAULT_PROFILE_RULES,
  ensureCoreManualFile,
  ensureExpertDirs,
  getExpertDir,
  hashText,
  listNoteDocs,
  listWikiDocs,
  noteRelPath,
  readExpertText,
  readSourcesManifest,
  syncSourcesManifest,
  writeDocToDisk,
  writeTextFile,
} from './wiki'

function moveFileSafe(src: string, dst: string): void {
  if (!fs.existsSync(src)) return
  if (fs.existsSync(dst)) {
    try {
      fs.unlinkSync(src)
    } catch {
      /* 忽略 */
    }
    return
  }
  writeTextFile(dst, readExpertText(src))
  try {
    fs.unlinkSync(src)
  } catch {
    /* 忽略 */
  }
}

function safeRelSegment(rel: string): string {
  return rel
    .replace(/\\/g, '/')
    .split('/')
    .filter((s) => s && s !== '.' && s !== '..')
    .join('/')
}

function writeSourcesManifestSafe(id: string, files: Record<string, { sha256: string; chars: number; addedAt: string }>): void {
  writeJson(path.join(getExpertDir(id), 'sources', 'manifest.json'), {
    version: 1,
    updatedAt: new Date().toISOString(),
    files,
  })
}

/** 从旧正文里的 raw/articles/xx.md、sources/xx.md 引用推断真实存在的 sources/ 证据路径 */
function inferEvidenceSources(id: string, body: string, hintSources: string[]): string[] {
  const dir = path.join(getExpertDir(id), 'sources')
  const out: string[] = []
  const addIfExists = (rel: string) => {
    const clean = rel.replace(/\\/g, '/').replace(/^\/+/, '')
    const target = clean.startsWith('sources/') ? clean : `sources/${clean}`
    if (fs.existsSync(path.join(getExpertDir(id), target)) && !out.includes(target)) out.push(target)
  }
  for (const h of hintSources) addIfExists(h)
  for (const m of body.matchAll(/(?:raw\/(?:articles|papers|assets)\/|sources\/)([^\s/()（）"'`>\]，。、【】]+\.[a-zA-Z0-9]+)/g)) {
    const base = m[1].split('/').pop() || ''
    if (base && fs.existsSync(path.join(dir, base))) addIfExists(`sources/${base}`)
  }
  return out
}

function ensureDocFrontmatter(id: string, relPath: string, isNote: boolean, hintSources: string[] = []): void {
  const full = path.join(getExpertDir(id), safeRelSegment(relPath))
  const raw = readExpertText(full)
  if (!raw) return
  const hasFm = raw.startsWith('---\n') || raw.startsWith('---\r\n')
  if (hasFm && /^authorship:/m.test(raw.split('---')[1] || '')) {
    // 已有 provenance 但缺溯源证据时，从旧正文引用补齐真实存在的 sources/ 证据（不改正文与审核状态）
    const parsed = parseFrontmatter(raw)
    const prov = readProvenance(parsed.meta)
    if (prov.sources.length === 0) {
      const evidence = inferEvidenceSources(id, parsed.body, hintSources)
      if (evidence.length) {
        writeDocToDisk(
          id,
          relPath,
          path.basename(relPath, '.md'),
          parsed.body,
          { ...prov, sources: evidence },
          isNote ? undefined : 'concept'
        )
      }
    }
    return
  }
  const parsed = parseFrontmatter(raw)
  const m = parsed.body.match(/^#\s+(.+)$/m)
  const title = m ? m[1].trim() : path.basename(relPath, '.md')
  const body = parsed.body
    .replace(/^#\s+.+\r?\n?/, '')
    .trim()
  const evidence = inferEvidenceSources(id, body, hintSources)
  writeDocToDisk(id, relPath, title, body, newAiProvenance(new Date(), evidence, { aiRole: 'EDIT' }), isNote ? undefined : 'concept')
}

export function needsLayoutMigration(id: string): boolean {
  const dir = getExpertDir(id)
  return (
    !fs.existsSync(path.join(dir, 'schema', 'profile.json')) ||
    fs.existsSync(path.join(dir, 'CLAUDE.md')) ||
    fs.existsSync(path.join(dir, 'wiki', 'core.md')) ||
    fs.existsSync(path.join(dir, 'wiki', 'topics')) ||
    fs.existsSync(path.join(dir, 'wiki', 'sources')) ||
    fs.existsSync(path.join(dir, 'raw')) ||
    fs.existsSync(path.join(dir, 'usage.json')) ||
    fs.existsSync(path.join(dir, 'sources', 'usage.json')) ||
    !fs.existsSync(path.join(dir, 'sources', 'manifest.json'))
  )
}

export function migrateKnowledgeLayout(id: string): void {
  if (!id) return
  ensureExpertDirs(id)
  const dir = getExpertDir(id)

  const oldCore = path.join(dir, 'wiki', 'core.md')
  if (fs.existsSync(oldCore)) moveFileSafe(oldCore, path.join(dir, 'MoE.md'))
  ensureCoreManualFile(id)
  // 若 MoE.md 已存在而旧 CLAUDE.md 仍残留，移除旧名副本避免反复触发迁移
  const legacyClaude = path.join(dir, 'CLAUDE.md')
  if (fs.existsSync(path.join(dir, 'MoE.md')) && fs.existsSync(legacyClaude)) {
    try {
      fs.unlinkSync(legacyClaude)
    } catch {
      /* 忽略 */
    }
  }

  // usage.json 归入 governance/（不混入只读 sources/）
  const govUsage = path.join(dir, 'governance', 'usage.json')
  moveFileSafe(path.join(dir, 'sources', 'usage.json'), govUsage)
  const rootUsage = path.join(dir, 'usage.json')
  if (fs.existsSync(rootUsage)) {
    if (!fs.existsSync(govUsage)) moveFileSafe(rootUsage, govUsage)
    else {
      const oldArr = readJson<unknown[]>(rootUsage, [])
      const cur = readJson<unknown[]>(govUsage, [])
      writeJson(govUsage, [...cur, ...oldArr].slice(-100))
      try {
        fs.unlinkSync(rootUsage)
      } catch {
        /* 忽略 */
      }
    }
  }

  // 旧 raw/（含 articles/ papers/ 子目录）合并进 sources/ 根目录，绝不覆盖同名不同内容的文件
  const rawDir = path.join(dir, 'raw')
  if (fs.existsSync(rawDir)) {
    const files = readSourcesManifest(id).files
    const walkRaw = (cur: string): void => {
      for (const e of fs.readdirSync(cur, { withFileTypes: true })) {
        const full = path.join(cur, e.name)
        if (e.isDirectory()) {
          walkRaw(full)
        } else if (e.isFile() && e.name !== '_meta.json') {
          const base = safeRelSegment(e.name)
          let target = base
          let n = 2
          while (fs.existsSync(path.join(dir, 'sources', target))) {
            const existing = readExpertText(path.join(dir, 'sources', target))
            const txt = readExpertText(full)
            if (existing === txt) break
            target = base.replace(/(\.[a-z0-9]+)?$/i, `-${n}$1`)
            n++
          }
          const dst = path.join(dir, 'sources', target)
          if (!fs.existsSync(dst)) {
            const txt = readExpertText(full)
            writeTextFile(dst, txt)
            files[target] = { sha256: hashText(txt), chars: txt.length, addedAt: new Date().toISOString() }
          }
        }
      }
    }
    walkRaw(rawDir)
    writeSourcesManifestSafe(id, files)
    try {
      fs.rmSync(rawDir, { recursive: true, force: true })
    } catch {
      /* 忽略 */
    }
  }
  syncSourcesManifest(id)

  const oldTopics = path.join(dir, 'wiki', 'topics')
  if (fs.existsSync(oldTopics)) {
    for (const f of fs.readdirSync(oldTopics)) {
      if (f.endsWith('.md')) moveFileSafe(path.join(oldTopics, f), path.join(dir, 'wiki', 'concepts', f))
    }
    try {
      fs.rmSync(oldTopics, { recursive: true, force: true })
    } catch {
      /* 忽略 */
    }
  }

  // 旧 wiki/sources/（资料摘要页）归入 notes/ 协作层，标 AI 待确认
  const oldWikiSources = path.join(dir, 'wiki', 'sources')
  if (fs.existsSync(oldWikiSources)) {
    for (const f of fs.readdirSync(oldWikiSources)) {
      if (!f.endsWith('.md')) continue
      const slug = f.slice(0, -3).replace(/^src-/, '')
      let dst = noteRelPath(slug || f)
      let n = 2
      while (fs.existsSync(path.join(dir, dst))) {
        dst = noteRelPath(`${slug || 'note'}-${n}`)
        n++
      }
      moveFileSafe(path.join(oldWikiSources, f), path.join(dir, dst))
      ensureDocFrontmatter(id, dst, true, [`sources/${slug}.md`])
    }
    try {
      fs.rmSync(oldWikiSources, { recursive: true, force: true })
    } catch {
      /* 忽略 */
    }
  }

  const pf = path.join(dir, 'schema', 'profile.json')
  const prevRules = readJson<Record<string, unknown>>(pf, {})
  writeJson(pf, {
    ...DEFAULT_PROFILE_RULES,
    ...prevRules,
    roles: { ...DEFAULT_PROFILE_RULES.roles },
  })
  for (const doc of listNoteDocs(id)) ensureDocFrontmatter(id, doc.path, true)
  for (const doc of listWikiDocs(id)) ensureDocFrontmatter(id, doc.path, false)
}
