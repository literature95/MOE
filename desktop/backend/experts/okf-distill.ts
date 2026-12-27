// OKF v0.3 会话/任务蒸馏闭环（对齐 knowledge-compiler/scripts/distill-session）。
// 事件驱动：只在里程碑通过 / 任务完成 / 人工触发时运行，绝不每轮对话自动刷新 MoE.md。
// 流程：收集轨迹 → 固化不可变证据 → 矛盾/查重预览 → 经写门写 notes/ 草稿 → 更新 index/log → lint。
import fs from 'fs'
import path from 'path'
import { getMissionsDir } from '../missions/store'
import { listVaultNotes } from '../missions/memory-vault'
import type { Mission } from '../missions/types'
import { putImmutableSource, getExpertDir, hashText } from './wiki'
import { preflightExpertWrite } from './write-gate'
import { appendOkfLog, ensureOkfVault, rebuildOkfIndexes, saveOkfNote } from './okf-vault'
import { checkOkfDuplicate, queryOkfVault } from './okf-query'
import { lintOkfSummary } from './okf-lint'
import { refreshMoeSnapshot } from './moe-snapshot'

export interface OkfDistillCandidate {
  title: string
  body: string
  description: string
  tags: string[]
  type: string
  kind: 'lesson' | 'decision' | 'fact' | 'milestone'
  sources: Array<{ id: string; resource: string; title: string }>
}

export interface OkfDistillResult {
  expertId: string
  evidence: string
  written: string[]
  duplicates: Array<{ title: string; status: 'exists' | 'probable'; match?: string }>
  lint: { errors: number; warnings: number }
  moeChanged: false
}

function readMissionEvents(missionId: string): string[] {
  const safe = missionId.replace(/[^a-zA-Z0-9_\-]/g, '')
  const file = path.join(getMissionsDir(), `${safe}.jsonl`)
  if (!fs.existsSync(file)) return []
  return fs
    .readFileSync(file, 'utf-8')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(-120)
}

/** 从任务轨迹中确定性抽取可复用经历（不依赖 4B 模型，保证事件驱动链路稳定） */
export function collectMissionCandidates(mission: Mission): OkfDistillCandidate[] {
  const out: OkfDistillCandidate[] = []
  const cur = mission.milestones?.find((m) => m.status === 'done') || mission.milestones?.[0]
  const vault = listVaultNotes(mission.id)
  const events = readMissionEvents(mission.id)

  for (const n of vault) {
    if (n.kind === 'journal') continue
    if (!['fact', 'preference', 'lesson', 'decision'].includes(n.kind)) continue
    out.push({
      title: n.title,
      description: `${mission.objective.slice(0, 60)} · ${n.kind}`,
      body: n.body,
      tags: ['mission', n.kind, ...(n.tags || [])],
      type: n.kind === 'lesson' ? 'pattern' : n.kind === 'decision' ? 'synthesis' : 'concept',
      kind: n.kind as OkfDistillCandidate['kind'],
      sources: [],
    })
  }

  if (cur && cur.status === 'done') {
    const lines = [
      `目标：${mission.objective}`,
      `里程碑：${cur.label}`,
      `验收标准：${cur.acceptance || '无'}`,
      cur.evidence ? `证据：${cur.evidence}` : '',
      `轮次：${mission.turnsUsed}`,
      mission.lastReply ? `最近报告：${mission.lastReply.slice(0, 600)}` : '',
    ].filter(Boolean)
    out.push({
      title: `里程碑经历 · ${cur.label}`,
      description: `${mission.objective.slice(0, 60)} · 已完成「${cur.label}」`,
      body: [
        `在任务「${mission.objective}」中完成了里程碑「${cur.label}」。`,
        ...lines,
        events.length ? `事件数：${events.length}（原始轨迹见 sources 证据）` : '',
      ]
        .filter(Boolean)
        .join('\n\n'),
      tags: ['mission', 'milestone', 'experience'],
      type: 'synthesis',
      kind: 'milestone',
      sources: [],
    })
  }
  return out
}

/** 把一次任务经历蒸馏进指定专家的记忆库 */
export function distillMissionToOkf(mission: Mission, expertIds: string[]): OkfDistillResult[] {
  const ids = [...new Set(expertIds.filter(Boolean))]
  const candidates = collectMissionCandidates(mission)
  const results: OkfDistillResult[] = []
  for (const expertId of ids) {
    results.push(applyOkfDistill(expertId, candidates, `mission:${mission.id}`))
  }
  return results
}

/** 通用蒸馏入口：固化证据 → 写 notes/ 草稿 → 同步索引与日志 → lint */
export function applyOkfDistill(
  expertId: string,
  candidates: OkfDistillCandidate[],
  origin: string
): OkfDistillResult {
  ensureOkfVault(expertId)
  const stamp = new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14)
  const raw = [
    `# 蒸馏原始证据 · ${origin}`,
    '',
    `时间：${new Date().toISOString()}`,
    '',
    ...candidates.map((c) => `## ${c.title}\n\n${c.body}\n`),
  ].join('\n')
  const source = putImmutableSource(expertId, `distill-${stamp}-${hashText(origin).slice(0, 6)}.md`, raw)
  const evidenceRef = `sources/${source.rel}`
  const written: string[] = []
  const duplicates: OkfDistillResult['duplicates'] = []

  for (const c of candidates.slice(0, 8)) {
    const dup = checkOkfDuplicate(expertId, c.title)
    if (dup.status !== 'unknown') {
      duplicates.push({ title: c.title, status: dup.status, match: dup.match?.path })
      continue
    }
    const slug = c.title
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || `note-${Date.now().toString(36)}`
    const relPath = `notes/distill-${slug}.md`
    const pre = preflightExpertWrite(relPath, { actor: 'auto' })
    if (!pre.ok) continue
    const existing = queryOkfVault(expertId, c.title, { limit: 2 })
    const conflictHint = existing.alerts.length
      ? `\n\n> 认知冲突提示：${existing.alerts.map((a) => a.message).join('；')}`
      : ''
    const srcId = hashText(evidenceRef).slice(0, 10)
    saveOkfNote(expertId, {
      relPath,
      title: c.title,
      description: c.description,
      body: `${c.body}${conflictHint}`,
      type: c.type,
      tags: c.tags,
      status: 'draft',
      authorship: 'AI',
      sources: [{ id: srcId, resource: `/${evidenceRef}`, title: `蒸馏证据 · ${origin}` }],
    })
    written.push(relPath)
  }
  rebuildOkfIndexes(expertId)
  appendOkfLog(expertId, 'distill-session', `${origin}：候选 ${candidates.length} 篇，写入 ${written.length} 篇草稿，去重 ${duplicates.length} 篇`)
  const lint = lintOkfSummary(expertId)
  return {
    expertId,
    evidence: evidenceRef,
    written,
    duplicates,
    lint: { errors: lint.errors, warnings: lint.warnings },
    moeChanged: false,
  }
}

/** 人工确认草稿后编译到 wiki/（schema 层 MoE.md 不自动改写） */
export function compileOkfDraft(expertId: string, draftPath: string, section: string): string {
  const dir = getExpertDir(expertId)
  const raw = fs.readFileSync(path.join(dir, draftPath.replace(/^\/+/, '')), 'utf-8')
  const body = raw.replace(/^---[\s\S]*?---\s*/, '').trim()
  const title = /^#\s+(.+)$/m.exec(body)?.[1]?.trim() || path.posix.basename(draftPath, '.md')
  const safeSection = ['entities', 'concepts', 'patterns', 'synthesis', 'sources', 'comparisons'].includes(section)
    ? section
    : 'concepts'
  const slug = title
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || `note-${Date.now().toString(36)}`
  const relPath = `wiki/${safeSection}/${slug}.md`
  const pre = preflightExpertWrite(relPath, { actor: 'auto' })
  if (!pre.ok) throw new Error(pre.reason)
  saveOkfNote(expertId, {
    relPath,
    title,
    description: body.replace(/[#*`>\n]/g, ' ').trim().slice(0, 140),
    body,
    type: safeSection.replace(/s$/, ''),
    tags: ['compiled'],
    status: 'draft',
    authorship: 'AI',
  })
  appendOkfLog(expertId, 'compile', `${draftPath} → ${relPath}`)
  // 草稿进入知识层：属于事件，触发一次快照刷新（内容未变则不写新版本）
  try {
    refreshMoeSnapshot(expertId, 'draft-compiled')
  } catch (e) {
    console.warn('[moe-snapshot] 刷新失败:', (e as Error).message)
  }
  return relPath
}
