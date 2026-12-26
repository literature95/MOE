// 给指定专家喂一个本地 skill 文件夹：把文件夹里的教材原文登记到 sources/（教材层绿色），
// 可选由当前对话模型生成协作笔记草稿（记忆层黄色，待人审）；绝不改写 MoE.md 同构底层。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { getExpert, runExpertLLM, type ExpertLLMConfig } from './manager'
import {
  CORE_MANUAL_FILENAME,
  hashText,
  readSourcesManifest,
  syncSourcesManifest,
  writeSource,
} from './wiki'
import { appendExpertAudit } from './governance'
import { ingestExpertRaw } from './wiki-workflows'

const TEXT_EXT = /\.(md|markdown|txt)$/i
const SKIP_DIRS = new Set(['.git', '.github', 'node_modules', 'dist', 'assets', 'images', '.obsidian'])
const MAX_FILES = 160
const MAX_TOTAL_CHARS = 2_000_000
const MAX_FILE_CHARS = 200_000
const MAX_SUMMARY_INPUT = 3_600
/** 单次内化学习请求需在 IPC 30s 超时内返回：模型生成笔记最多等 24s，超时自动降级为仅写入教材 */
const SUMMARY_TIMEOUT_MS = 24_000

export interface LearnFolderResult {
  folder: string
  folderName: string
  files: number
  added: number
  reused: number
  chars: number
  sources: string[]
  notes: number
  usedLLM: boolean
}

function validateFolder(raw: string): string {
  const input = String(raw || '').trim()
  if (!input) throw new Error('请填写 skill 文件夹路径')
  const resolved = path.resolve(input)
  const parsed = path.parse(resolved)
  const home = path.resolve(os.homedir())
  const moeHome = path.join(home, '.moe')
  if (resolved === parsed.root || resolved === home || resolved === moeHome || resolved.startsWith(moeHome + path.sep)) {
    throw new Error('不允许把系统根目录或 MoE 数据目录作为教材文件夹')
  }
  if (/(^|[\\/])(Windows|Program Files|Program Files \(x86\)|AppData)([\\/]|$)/i.test(resolved)) {
    throw new Error('不允许读取系统目录')
  }
  if (!fs.existsSync(resolved)) throw new Error(`文件夹不存在：${resolved}`)
  if (!fs.statSync(resolved).isDirectory()) throw new Error('不是文件夹，请指定目录路径')
  return resolved
}

function collectTextFiles(root: string): string[] {
  const out: string[] = []
  const walk = (cur: string): void => {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      if (e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue
      const full = path.join(cur, e.name)
      try {
        if (e.isDirectory()) walk(full)
        else if (e.isFile() && TEXT_EXT.test(e.name) && e.name !== CORE_MANUAL_FILENAME && e.name !== 'CLAUDE.md') {
          out.push(full)
        }
      } catch {
        /* 忽略不可访问项 */
      }
    }
  }
  walk(root)
  const rank = (p: string): number => {
    const b = path.basename(p).toLowerCase()
    if (b === 'skill.md') return 0
    if (b === 'readme.md') return 1
    return 2
  }
  out.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
  return out.slice(0, MAX_FILES)
}

function writeLessonSource(expertId: string, rel: string, text: string): { rel: string; reused: boolean; chars: number } {
  const clipped = String(text || '').slice(0, MAX_FILE_CHARS)
  const manifest = readSourcesManifest(expertId).files
  const existing = manifest[rel]
  if (existing && existing.sha256 === hashText(clipped)) {
    return { rel, reused: true, chars: clipped.length }
  }
  let target = rel
  let n = 2
  while (manifest[target] && manifest[target].sha256 !== hashText(clipped)) {
    target = rel.replace(/(\.[a-z0-9]+)?$/i, `-${n}$1`)
    n++
  }
  writeSource(expertId, target, clipped)
  return { rel: target, reused: false, chars: clipped.length }
}

export async function learnFolder(opts: {
  expertId: string
  folder: string
  llm?: ExpertLLMConfig
  useLLM?: boolean
}): Promise<LearnFolderResult> {
  const expert = getExpert(opts.expertId)
  if (!expert) throw new Error(`未找到专家：${opts.expertId}`)
  if (expert.reviewLock) throw new Error('审核锁已开启：请先解锁后再内化学习材料')
  const root = validateFolder(opts.folder)
  const folderName = path.basename(root)
  const files = collectTextFiles(root)

  let added = 0
  let reused = 0
  let chars = 0
  const sources: string[] = []
  const digestParts: string[] = []
  let totalChars = 0

  for (const full of files) {
    const rel = path.relative(root, full).replace(/\\/g, '/')
    const text = fs.readFileSync(full, 'utf-8').replace(/^\uFEFF/, '')
    if (!text.trim()) continue
    if (totalChars + text.length > MAX_TOTAL_CHARS) break
    totalChars += text.length
    const target = `${folderName}/${rel}`
    const r = writeLessonSource(expertIdSafe(opts.expertId), target, text)
    if (r.reused) reused++
    else added++
    chars += r.chars
    sources.push(`sources/${r.rel}`)
    if (digestParts.join('\n').length < MAX_SUMMARY_INPUT) {
      digestParts.push(`## ${rel}\n${text.slice(0, 4000)}`)
    }
  }
  syncSourcesManifest(expertIdSafe(opts.expertId))
  if (sources.length === 0) throw new Error('文件夹内没有可读取的 Markdown / 文本教材')

  let notes = 0
  let usedLLM = false
  if (opts.useLLM !== false && opts.llm?.provider && opts.llm?.model && digestParts.length) {
    const system =
      '你是专家学习助手。根据给定的教材材料，提炼一份“学习笔记”，用第二人称写成可执行准则与关键知识要点。' +
      '只输出 markdown 正文，不出现“技能/手册/加载/调用专家”等过程字样；不覆盖同构底层地基。'
    const user = `教材目录：${folderName}\n\n${digestParts.join('\n\n').slice(0, MAX_SUMMARY_INPUT)}`
    const summary = await runExpertLLM(opts.llm, system, user, 600, SUMMARY_TIMEOUT_MS)
    if (summary) {
      const ingested = await ingestExpertRaw(expertIdSafe(opts.expertId), {
        name: `${folderName}-学习笔记.md`,
        content: summary,
        llm: opts.llm,
        useLLM: false,
      })
      notes = ingested.notes.length
      usedLLM = true
    }
  }

  appendExpertAudit(expertIdSafe(opts.expertId), {
    actor: 'human',
    action: 'learn_folder',
    detail: `${folderName} · 教材 ${sources.length} 篇（新增 ${added} / 复用 ${reused}）· ${chars} 字${usedLLM ? ' · 已生成学习笔记草稿' : ''}`,
    version: expert.version,
  })

  return { folder: root, folderName, files: sources.length, added, reused, chars, sources, notes, usedLLM }
}

function expertIdSafe(id: string): string {
  return String(id || '').replace(/[^A-Za-z0-9_-]/g, '')
}

export function previewFolder(raw: string): { folder: string; folderName: string; files: string[] } {
  const root = validateFolder(raw)
  const files = collectTextFiles(root).map((f) => path.relative(root, f).replace(/\\/g, '/'))
  return { folder: root, folderName: path.basename(root), files }
}
