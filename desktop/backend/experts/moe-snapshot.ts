// 方案 B：MoE.md = 由同构底层记忆自动刷新的「当前状态快照」。
// 刷新是事件驱动的：仅在人工确认（verified）、事实修订应用、纠正确认时触发；
// 绝不每轮对话自动刷，否则系统提示抖动且不可复现。
// 写门语义：只允许「系统从记忆生成的快照段」被自动改写；人工正文与规则仍需人工明确指令。
import fs from 'fs'
import path from 'path'
import { getExpertDir, readExpertProfile, commitPromptChange } from './wiki'
import { appendExpertAudit } from './governance'
import { ensureExpertMindSnapshot } from './mind-graph'
import { hasValidHumanVerification, okfDate } from './okf-types'
import { listOkfNotes } from './okf-vault'

export const MOE_SNAPSHOT_MARKER = '## 当前状态快照'
export const MOE_MANUAL_MARKER = 'manual_override'

const MAX_RULES = 8
const MAX_LESSONS = 5
const MAX_CORRECTIONS = 5
const MAX_SNAPSHOT_CHARS = 2400

export interface MoeSnapshotRule {
  title: string
  path: string
  note: string
}

export interface MoeSnapshotData {
  generatedAt: string
  reason: string
  rules: MoeSnapshotRule[]
  lessons: Array<{ title: string; path: string }>
  corrections: Array<{ at: string; text: string; confirmed: string }>
  stats: { notes: number; wiki: number; drafts: number; verified: number }
}

/** 采集当前已确认的知识：wiki 中 status=stable 且带有效人工确认的笔记 */
export function collectMoeSnapshotData(expertId: string, reason: string): MoeSnapshotData {
  const notes = listOkfNotes(expertId)
  const verified = notes.filter((n) => hasValidHumanVerification(n.fm))
  const rules: MoeSnapshotRule[] = verified
    .filter((n) => n.path.startsWith('wiki/'))
    .map((n) => ({
      title: n.fm.title || path.posix.basename(n.path, '.md'),
      path: n.path,
      note: (n.fm.description || '').slice(0, 90),
    }))
  const lessons = verified
    .filter((n) => n.path.startsWith('notes/'))
    .map((n) => ({
      title: n.fm.title || path.posix.basename(n.path, '.md'),
      path: n.path,
    }))
  return {
    generatedAt: okfDate(),
    reason,
    rules: rules.slice(0, MAX_RULES),
    lessons: lessons.slice(0, MAX_LESSONS),
    corrections: readConfirmedCorrections(expertId),
    stats: {
      notes: notes.length,
      wiki: notes.filter((n) => n.path.startsWith('wiki/')).length,
      drafts: notes.filter((n) => n.fm.review_required).length,
      verified: verified.length,
    },
  }
}

/** 从 corrections.md 读取已确认的纠正事件（经历层 → 记忆层） */
function readConfirmedCorrections(expertId: string): MoeSnapshotData['corrections'] {
  const file = path.join(getExpertDir(expertId), 'corrections.md')
  if (!fs.existsSync(file)) return []
  const lines = fs.readFileSync(file, 'utf-8').split(/\r?\n/)
  const out: MoeSnapshotData['corrections'] = []
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*-\s*\[(\d{2}:\d{2})\]\s*(.+)$/.exec(lines[i])
    if (!m) continue
    const tail = lines.slice(i + 1, i + 6)
    const conf = tail.find((t) => /Confirmed:/i.test(t))?.match(/Confirmed:\s*(.+)/i)?.[1]?.trim() || 'pending'
    if (/pending/i.test(conf)) continue
    out.push({ at: m[1], text: m[2].trim().slice(0, 120), confirmed: conf })
    if (out.length >= MAX_CORRECTIONS) break
  }
  return out
}

/** 渲染快照段（受预算约束，避免系统提示膨胀） */
export function renderMoeSnapshotSection(data: MoeSnapshotData): string {
  const lines: string[] = [MOE_SNAPSHOT_MARKER, '']
  lines.push(
    `> 本段由系统从记忆库自动刷新（${data.generatedAt} · 触发：${data.reason}），不是人工规则。` +
      '人工要改写请直接编辑本文件，并在段内注明这是人工覆盖内容，刷新时将保留人工部分。',
    ''
  )
  if (data.rules.length) {
    lines.push('### 已确认的规则与知识')
    for (const r of data.rules) lines.push(`- ${r.title}${r.note ? ` — ${r.note}` : ''}（\`${r.path}\`）`)
    lines.push('')
  }
  if (data.lessons.length) {
    lines.push('### 已确认的教训')
    for (const l of data.lessons) lines.push(`- ${l.title}（\`${l.path}\`）`)
    lines.push('')
  }
  if (data.corrections.length) {
    lines.push('### 已确认的纠正')
    for (const c of data.corrections) lines.push(`- [${c.at}] ${c.text}（${c.confirmed}）`)
    lines.push('')
  }
  if (!data.rules.length && !data.lessons.length && !data.corrections.length) {
    lines.push('尚无经人工确认的记忆。知识只有在被确认后才会进入这里。', '')
  }
  lines.push(
    `### 记忆库概览`,
    `笔记 ${data.stats.notes} 篇 · 知识页 ${data.stats.wiki} 篇 · 待审草稿 ${data.stats.drafts} 篇 · 已确认 ${data.stats.verified} 篇`,
    ''
  )
  let out = lines.join('\n')
  if (out.length > MAX_SNAPSHOT_CHARS) {
    out = `${out.slice(0, MAX_SNAPSHOT_CHARS)}\n…（快照已按预算截断，完整内容见记忆库索引 index.md）\n`
  }
  return out.trimEnd() + '\n'
}

/** 取出正文中的旧快照段（含 marker 到下一个二级标题之前） */
export function extractMoeSnapshotSection(text: string): { before: string; after: string; section: string } {
  const idx = text.indexOf(MOE_SNAPSHOT_MARKER)
  if (idx < 0) return { before: text.trimEnd(), after: '', section: '' }
  const rest = text.slice(idx + MOE_SNAPSHOT_MARKER.length)
  const nextH2 = rest.search(/\n##\s+/)
  const section = nextH2 < 0 ? rest : rest.slice(0, nextH2)
  const tail = nextH2 < 0 ? '' : rest.slice(nextH2)
  return { before: text.slice(0, idx).trimEnd(), after: tail.trimEnd(), section }
}

/** 比较快照内容时忽略刷新时间与触发来源，避免每次刷新都写新版本导致系统提示抖动 */
function normalizeSnapshot(section: string): string {
  return section
    .replace(/（\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z · 触发：[^）]*）/g, '（刷新标记）')
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z/g, 'TIME')
    .trim()
}

/**
 * 事件驱动刷新 MoE.md 快照段。
 * - 内容无变化则不写（避免版本号膨胀与系统提示抖动）
 * - 旧段含 manual_override 时保留人工内容，仅追加「待确认更新」提示
 */
export function refreshMoeSnapshot(
  expertId: string,
  reason: string
): { changed: boolean; version: number; skipped?: 'manual_override' | 'unchanged' | 'no-expert' } {
  const expert = readExpertProfile(expertId)
  if (!expert) return { changed: false, version: 0, skipped: 'no-expert' }
  const current = expert.prompt || ''
  const { before, after, section } = extractMoeSnapshotSection(current)
  const data = collectMoeSnapshotData(expertId, reason)
  const nextSection = renderMoeSnapshotSection(data)
  if (section.includes(MOE_MANUAL_MARKER)) {
    const known = new Set(
      Array.from(section.matchAll(/`([^`]+)`/g))
        .map((m) => m[1])
        .filter(Boolean)
    )
    const fresh = [...data.rules, ...data.lessons].filter((r) => !known.has(r.path))
    const hintLines = [
      '> 待系统确认的更新：检测到新的已确认记忆，但人工标注 ' + MOE_MANUAL_MARKER + ' 优先，未自动覆盖。',
    ]
    if (fresh.length) {
      hintLines.push('> 待纳入的规则：')
      for (const r of fresh.slice(0, MAX_RULES)) hintLines.push(`> - ${r.title}（\`${r.path}\`）`)
    }
    const merged = `${section.trimEnd()}\n${hintLines.join('\n')}\n`
    if (current.includes(merged.trim())) return { changed: false, version: expert.version, skipped: 'manual_override' }
    const prompt = [before, `${MOE_SNAPSHOT_MARKER}${merged}`, after].filter(Boolean).join('\n\n')
    const next = commitPromptChange(expertId, prompt, `系统快照刷新（保留人工覆盖）：${reason}`)
    afterRefresh(expertId, reason)
    return { changed: true, version: next?.version ?? expert.version, skipped: 'manual_override' }
  }
  const sectionBody = normalizeSnapshot(section)
  const nextBody = normalizeSnapshot(nextSection.replace(MOE_SNAPSHOT_MARKER, ''))
  if (sectionBody === nextBody) {
    return { changed: false, version: expert.version, skipped: 'unchanged' }
  }
  const prompt = [before, nextSection.trimEnd(), after].filter(Boolean).join('\n\n')
  const next = commitPromptChange(expertId, prompt, `系统快照刷新：${reason}`)
  afterRefresh(expertId, reason)
  return { changed: true, version: next?.version ?? expert.version }
}

function afterRefresh(expertId: string, reason: string): void {
  try {
    appendExpertAudit(expertId, {
      actor: 'auto',
      action: 'moe_snapshot',
      detail: `MoE.md 当前状态快照刷新（${reason}）`,
    })
  } catch {
    /* 审计失败不影响刷新 */
  }
  try {
    ensureExpertMindSnapshot(expertId, `moe-snapshot:${reason}`)
  } catch (e) {
    console.warn('[moe-snapshot] 图谱快照失败:', (e as Error).message)
  }
}
