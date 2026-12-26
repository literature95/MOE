// 里程碑检测：轮末扫描工作区，统计字数/收入，对跨过阈值的里程碑自动打点（去重）。
// 设计目标：时间线只展示关键节点，自动节点由本模块产生，人工节点由 mission_update(add_milestone) 产生。
import fs from 'fs'
import path from 'path'
import { appendEvent, readEvents } from './store'
import type { MilestoneDef, Mission } from './types'

/** 中文友好的"字数"：去掉空白与 Markdown 标记后的可见字符数 */
export function countWords(text: string): number {
  const cleaned = text
    .replace(/```[\s\S]*?```/g, '')
    .replace(/[#>*_`~|\[\]()]/g, '')
    .replace(/\s+/g, '')
  return cleaned.length
}

/** 递归扫描工作区里的 .md 文件，返回总字数（跳过 node_modules/.git/隐藏目录） */
function scanMarkdownWords(ws: string, maxFiles = 2000): number {
  let total = 0
  let files = 0
  const walk = (dir: string, depth: number): void => {
    if (depth > 8 || files >= maxFiles) return
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch (_e) {
      return
    }
    for (const e of entries) {
      if (files >= maxFiles) break
      if (e.name.startsWith('.') || e.name === 'node_modules') continue
      const full = path.join(dir, e.name)
      if (e.isDirectory()) {
        walk(full, depth + 1)
      } else if (e.isFile() && /\.md$/i.test(e.name)) {
        try {
          total += countWords(fs.readFileSync(full, 'utf-8'))
          files++
        } catch (_e) {
          /* 读不到就跳过 */
        }
      }
    }
  }
  walk(ws, 0)
  return total
}

/** 从写作计划 JSON 里汇总已回填的 wordCount（技能的校验脚本会写这个字段） */
function planWords(ws: string): number {
  const plan = path.join(ws, '02-写作计划.json')
  try {
    const raw = fs.readFileSync(plan, 'utf-8').replace(/^\uFEFF/, '')
    const j = JSON.parse(raw) as { chapters?: Array<{ wordCount?: number; wordCountPass?: boolean }> }
    const chapters = Array.isArray(j.chapters) ? j.chapters : []
    const sum = chapters.reduce((a, c) => a + (typeof c.wordCount === 'number' ? c.wordCount : 0), 0)
    return sum
  } catch (_e) {
    return 0
  }
}

/** 统计作品字数：优先用写作计划回填值，否则扫描 markdown */
export function collectWords(ws: string): number {
  const planned = planWords(ws)
  return planned > 0 ? planned : scanMarkdownWords(ws)
}

/**
 * 从收入证据文本里提取累计收入（元）。
 * 支持：显式「累计收入：12345 元」「总计 ¥12,345」等，以及所有金额求和（保守取最大值，避免重复累加）。
 */
export function parseMoney(text: string): number {
  let max = 0
  const labeled = /累计(?:收入|收益|稿费|金额)?\s*[:：]?\s*[¥￥]?\s*([\d,]+(?:\.\d+)?)\s*元?/g
  for (const m of text.matchAll(labeled)) {
    const n = Number(m[1].replace(/,/g, ''))
    if (Number.isFinite(n)) max = Math.max(max, n)
  }
  const total = /总(?:收入|计|收益|稿费)\s*[:：]?\s*[¥￥]?\s*([\d,]+(?:\.\d+)?)\s*元?/g
  for (const m of text.matchAll(total)) {
    const n = Number(m[1].replace(/,/g, ''))
    if (Number.isFinite(n)) max = Math.max(max, n)
  }
  return max
}

/** 从工作区读取累计收入：优先 收入证据.md，其次 income.md / revenue.md */
export function collectMoney(ws: string): number {
  for (const name of ['收入证据.md', 'income.md', 'revenue.md', '收入.md']) {
    const f = path.join(ws, name)
    try {
      if (fs.existsSync(f)) {
        const n = parseMoney(fs.readFileSync(f, 'utf-8'))
        if (n > 0) return n
      }
    } catch (_e) {
      /* 忽略 */
    }
  }
  return 0
}

/** 已被打点的里程碑 id 集合（从事件流读，避免重启后重复打点） */
function reachedIds(missionId: string): Set<string> {
  const out = new Set<string>()
  for (const e of readEvents(missionId)) {
    if (e.type === 'milestone' && typeof e.id === 'string') out.add(e.id)
  }
  return out
}

export interface DetectResult {
  /** 本次新打点的里程碑 */
  reached: MilestoneDef[]
  words: number
  money: number
}

/** 轮末检测：对自动里程碑（words/money）跨阈值的写事件，返回新达成列表 */
export function detectMilestones(mission: Mission): DetectResult {
  const defs = mission.milestones || []
  const autos = defs.filter((d) => d.kind === 'words' || d.kind === 'money')
  const empty: DetectResult = { reached: [], words: 0, money: 0 }
  if (!mission.workspace || !autos.length) return empty

  const words = autos.some((d) => d.kind === 'words') ? collectWords(mission.workspace) : 0
  const money = autos.some((d) => d.kind === 'money') ? collectMoney(mission.workspace) : 0
  const reached = reachedIds(mission.id)
  const fresh: MilestoneDef[] = []

  for (const d of autos) {
    if (!d.target || reached.has(d.id)) continue
    const value = d.kind === 'words' ? words : money
    if (value >= d.target) {
      appendEvent(mission.id, {
        type: 'milestone',
        id: d.id,
        label: d.label,
        stage: d.stage || (d.kind === 'words' ? '创作' : '收入'),
        kind: d.kind,
        value,
        target: d.target,
        unit: d.unit || (d.kind === 'words' ? '字' : '元'),
      })
      fresh.push(d)
    }
  }
  return { reached: fresh, words, money }
}

/** 专家主动打点（人工里程碑）：由 mission_update(add_milestone) 调用 */
export function recordManualMilestone(mission: Mission, label: string, stage?: string): boolean {
  const id = `manual:${label}`
  if (reachedIds(mission.id).has(id)) return false
  appendEvent(mission.id, {
    type: 'milestone',
    id,
    label,
    stage: stage || '里程碑',
    kind: 'manual',
    unit: '',
  })
  return true
}

// ===== 里程碑驱动（每个里程碑有独立验收标准，逐级推进而不是死循环轮数） =====

/** 任务是否已有「带验收标准的里程碑」计划（由大模型规划产生） */
export function hasMilestonePlan(mission: Mission): boolean {
  return (mission.milestones || []).some((d) => !!d.acceptance && !!d.acceptance.trim())
}

/** 当前进行中的里程碑：第一个未通过的里程碑；全部通过返回 null */
export function currentMilestone(mission: Mission): MilestoneDef | null {
  const defs = mission.milestones || []
  if (!defs.length) return null
  return defs.find((d) => d.status !== 'done') || null
}

export interface MilestoneProgress {
  total: number
  done: number
  current: MilestoneDef | null
}

export function milestoneProgress(mission: Mission): MilestoneProgress {
  const defs = mission.milestones || []
  return {
    total: defs.length,
    done: defs.filter((d) => d.status === 'done').length,
    current: currentMilestone(mission),
  }
}

/** 写入/替换里程碑计划：保留已通过项的状态，首个未完成项自动置为 active */
export function setMilestonePlan(mission: Mission, defs: MilestoneDef[]): MilestoneDef[] {
  const prev = mission.milestones || []
  let activated = false
  const next = defs.map((d) => {
    const old = prev.find((p) => p.id === d.id)
    const out: MilestoneDef = { ...d }
    if (old?.status === 'done') {
      out.status = 'done'
      if (old.doneAt) out.doneAt = old.doneAt
      if (old.evidence) out.evidence = old.evidence
    } else if (!activated) {
      out.status = 'active'
      activated = true
    } else {
      out.status = 'pending'
    }
    return out
  })
  mission.milestones = next
  return next
}

/** 里程碑通过验收：标记 done、记录证据与事件，并把下一个 pending 置为 active */
export function completeMilestone(mission: Mission, id: string, evidence: string): MilestoneDef | null {
  const defs = mission.milestones || []
  const target = defs.find((d) => d.id === id)
  if (!target || target.status === 'done') return null
  const now = new Date().toISOString()
  target.status = 'done'
  target.doneAt = now
  if (evidence.trim()) target.evidence = evidence.trim().slice(0, 800)
  const next = defs.find((d) => d.status !== 'done')
  if (next && next.status !== 'active') next.status = 'active'
  appendEvent(mission.id, {
    type: 'milestone',
    id: target.id,
    label: target.label,
    stage: target.stage || '里程碑',
    kind: target.kind || 'criteria',
    evidence: target.evidence || '',
    unit: target.unit || '',
  })
  return target
}
