// OKF v0.3 三态事实修订（对齐 knowledge-compiler/scripts/vault_correct.py）。
// 默认只读 Plan / Diff；确认后 SHA-256 CAS 原子应用：
// AUTHORITATIVE 更新唯一权威页，RESTATEMENT 改为指向权威页的链接，HISTORICAL 原文一字不动。
import fs from 'fs'
import path from 'path'
import { getExpertDir, hashText } from './wiki'
import { appendOkfLog, getOkfNote, listOkfNotes, okfNotePath, rebuildOkfIndexes } from './okf-vault'
import { refreshMoeSnapshot } from './moe-snapshot'
import { writeOkfNoteText, type OkfNote } from './okf-types'

export interface OkfCorrectionDiff {
  path: string
  state: 'AUTHORITATIVE' | 'RESTATEMENT'
  before: string
  after: string
  sha256: string
}

export interface OkfCorrectionPlan {
  stale: string
  fact: string
  authoritative: string[]
  restatements: string[]
  historical: string[]
  diffs: OkfCorrectionDiff[]
  authorityTitle: string
}

export interface OkfCorrectionOptions {
  stale: string
  fact: string
  /** 显式指定权威页（bundle 根相对路径或标题） */
  target?: string
}

const HISTORICAL_STATUS = new Set(['deprecated', 'archived', 'completed', 'superseded', 'done'])

function isHistorical(note: OkfNote): boolean {
  const p = note.path
  if (p.startsWith('notes/') || p.startsWith('wiki/sources/')) return true
  if (p === 'index.md' || p === 'log.md' || p === 'purpose.md' || p.endsWith('/index.md')) return true
  if (/\d{4}-\d{2}(-\d{2})?/.test(path.posix.basename(p))) return true
  if (note.fm.status && HISTORICAL_STATUS.has(note.fm.status)) return true
  return false
}

/** 仅替换正文 prose；屏蔽 frontmatter、围栏代码、行内代码和已有 wikilink */
function replaceProse(body: string, stale: string, replacement: string): string {
  const parts: string[] = []
  const mask = /```[\s\S]*?```|`[^`\n]*`|\[\[[^\[\]\n]*\]\]/g
  let last = 0
  let m: RegExpExecArray | null
  while ((m = mask.exec(body))) {
    parts.push(sub(body.slice(last, m.index), stale, replacement))
    parts.push(m[0])
    last = m.index + m[0].length
  }
  parts.push(sub(body.slice(last), stale, replacement))
  return parts.join('')
}

function sub(text: string, stale: string, replacement: string): string {
  if (!stale) return text
  return text.split(stale).join(replacement)
}

/** 只读计划：分类三态并生成完整 diff，不写任何文件 */
export function planOkfCorrection(expertId: string, opts: OkfCorrectionOptions): OkfCorrectionPlan {
  const stale = String(opts.stale || '').trim()
  const fact = String(opts.fact || '').trim()
  if (!stale) throw new Error('必须显式给出 --stale（旧说法），不做启发式猜测')
  if (!fact) throw new Error('必须给出新的正确事实')
  const notes = listOkfNotes(expertId)
  const matches = notes.filter((n) => n.body.includes(stale))
  const target = String(opts.target || '').trim()
  const explicit = matches.find(
    (n) => n.path === target.replace(/^\/+/, '') || n.fm.title === target
  )
  const living = matches.filter((n) => !isHistorical(n))
  // 优先采用已废弃概念的 superseded_by 目标作为唯一权威页（对齐 vault-correct 的真相收敛）
  const replacement = matches.find((n) => n.fm.status === 'deprecated' && n.fm.superseded_by)
  const replacementPath = replacement?.fm.superseded_by?.replace(/^\/+/, '')
  const replacementNote = replacementPath
    ? notes.find((n) => n.path === replacementPath && !isHistorical(n))
    : undefined
  const authority =
    explicit ||
    replacementNote ||
    living.find((n) => n.path.startsWith('wiki/')) ||
    living[0] ||
    null
  const authorityTitle = authority?.fm.title || path.posix.basename(target || '权威笔记').replace(/\.md$/, '')
  const authoritative: string[] = []
  const restatements: string[] = []
  const historical: string[] = []
  const diffs: OkfCorrectionDiff[] = []

  for (const n of matches) {
    if (authority && n.path === authority.path) {
      authoritative.push(n.path)
      const after = replaceProse(n.body, stale, fact)
      diffs.push({ path: n.path, state: 'AUTHORITATIVE', before: n.body, after, sha256: n.sha256 })
    } else if (isHistorical(n)) {
      historical.push(n.path)
    } else {
      restatements.push(n.path)
      const link = `[[${authorityTitle}]]`
      const after = replaceProse(n.body, stale, link)
      diffs.push({ path: n.path, state: 'RESTATEMENT', before: n.body, after, sha256: n.sha256 })
    }
  }
  return { stale, fact, authoritative, restatements, historical, diffs, authorityTitle }
}

/** 确认后原子应用：SHA-256 CAS 防并发覆盖；历史文件绝不触碰；追加 log.md */
export function applyOkfCorrection(
  expertId: string,
  plan: OkfCorrectionPlan
): { applied: string[]; conflicts: string[] } {
  const applied: string[] = []
  const conflicts: string[] = []
  const fullFor = (rel: string): string => path.join(getExpertDir(expertId), rel)
  for (const d of plan.diffs) {
    const full = fullFor(d.path)
    if (!fs.existsSync(full)) {
      conflicts.push(`${d.path}: 文件已不存在`)
      continue
    }
    const raw = fs.readFileSync(full, 'utf-8')
    if (hashText(raw) !== d.sha256) {
      conflicts.push(`${d.path}: SHA-256 冲突（并发修改），本次跳过`)
      continue
    }
    const note = getOkfNote(expertId, d.path)
    if (!note) continue
    const fm = { ...note.fm }
    if (d.state === 'AUTHORITATIVE') {
      fm.updated = new Date().toISOString().slice(0, 10)
      // 正文变化使 generated.at 前进，旧 verified 自动失效（fail-closed）
      if (fm.generated) fm.generated = { by: fm.generated.by, at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z') }
    }
    // writeOkfNoteText 内部经 writeTextFile 原子落盘（temp + rename）
    writeOkfNoteText(expertId, d.path, fm, d.after)
    applied.push(`${d.state}: ${d.path}`)
  }
  if (applied.length) {
    rebuildOkfIndexes(expertId)
    appendOkfLog(
      expertId,
      'correct',
      `「${plan.stale}」→「${plan.fact}」：更新 ${plan.authoritative.length} 篇权威页，转述改链 ${plan.restatements.length} 篇，保留历史 ${plan.historical.length} 篇`
    )
    // 事实修订属于事件：触发 MoE.md 当前状态快照刷新（仅在内容真变化时写入新版本）
    try {
      refreshMoeSnapshot(expertId, 'fact-corrected')
    } catch (e) {
      console.warn('[moe-snapshot] 刷新失败:', (e as Error).message)
    }
  }
  return { applied, conflicts }
}

export function okfCorrectionSummary(plan: OkfCorrectionPlan): string {
  return [
    `AUTHORITATIVE（${plan.authoritative.length}）：${plan.authoritative.join('、') || '无'}`,
    `RESTATEMENT（${plan.restatements.length}）：${plan.restatements.join('、') || '无'}`,
    `HISTORICAL（${plan.historical.length}，原文不动）：${plan.historical.join('、') || '无'}`,
  ].join('\n')
}
