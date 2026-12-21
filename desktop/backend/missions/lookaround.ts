// 只读巡检（P2-6，仿 Orca 的 Look around）：根据任务快照（目标/合同/里程碑/最近事件/工作区文件）
// 让模型给出最多 3 条具体的下一步建议；不调用任何工具、不改工作区，结果写入 suggestions 供人采纳或忽略。
import { randomUUID } from 'crypto'
import fs from 'fs'
import path from 'path'
import { completeOnce, extractJsonObject } from './judge'
import { resolveMissionLLM, type ResolvedLLM } from './llm'
import { appendEvent, listMissions, loadMission, readEvents, saveMission } from './store'
import {
  MAX_SUGGESTIONS,
  openDecisionGates,
  type Mission,
  type MissionSuggestion,
} from './types'

const LOOKAROUND_INTERVAL_MS = 4 * 3600 * 1000
const LOOKAROUND_MAX_SUGGESTIONS = 3

function snapshotWorkspace(ws: string | undefined): string {
  if (!ws) return '(未指定工作区)'
  try {
    if (!fs.existsSync(ws)) return `(工作区不存在：${ws})`
    const entries = fs.readdirSync(ws, { withFileTypes: true }).filter((e) => {
      const n = e.name
      return !['node_modules', '.git', 'dist', 'build', '.cache', '__pycache__'].includes(n)
    })
    const items = entries.slice(0, 60).map((e) => {
      let mtime = ''
      try {
        mtime = fs.statSync(path.join(ws, e.name)).mtime.toISOString().slice(0, 16).replace('T', ' ')
      } catch (_e) {
        /* 忽略 */
      }
      return `${e.isDirectory() ? '[目录] ' : ''}${e.name}${mtime ? ` (${mtime})` : ''}`
    })
    return items.length ? items.join('\n') : '(空目录)'
  } catch (e) {
    return `(读取工作区失败：${(e as Error).message})`
  }
}

function snapshotEvents(m: Mission): string {
  try {
    return readEvents(m.id, 16)
      .map((e) => {
        const s = (k: string): string => (e[k] === undefined || e[k] === null ? '' : String(e[k]))
        switch (e.type) {
          case 'status':
            return `- 状态 → ${s('status')}${s('reason') ? ` · ${s('reason').slice(0, 120)}` : ''}`
          case 'verdict':
            return `- 判定 ${s('verdict')} · ${s('reason').slice(0, 120)}`
          case 'gate':
            return `- 验收 ${s('gateId')} ${e.ok === true ? '通过' : '失败'}`
          case 'milestone':
            return `- 里程碑 ${s('label')}`
          case 'report':
            return `- 回执 ${s('outcome')} · ${s('summary').slice(0, 120)}`
          case 'turn_end':
            return `- 轮次结束 · ${s('reply').slice(0, 100)}`
          default:
            return ''
        }
      })
      .filter(Boolean)
      .join('\n')
  } catch (_e) {
    return ''
  }
}

function lookAroundPrompt(m: Mission): string {
  const a = m.acceptance
  const reached = new Set(
    readEvents(m.id).filter((e) => e.type === 'milestone' && e.id).map((e) => String(e.id))
  )
  const milestones = (m.milestones || [])
    .map((x) => `- ${reached.has(x.id) ? '★' : '○'} ${x.label}${x.target ? `（目标 ${x.target}${x.unit || ''}）` : ''}`)
    .join('\n')
  const gates = openDecisionGates(m)
  return `任务标题：${m.title}
目标：${m.objective}
终态：${a.outcome}
验证方式：${a.verification}
当前状态：${m.status}（已用 ${m.turnsUsed}/${m.budget.maxTurns} 轮）
最近判定：${m.lastVerdict?.reason || '(无)'}
最近一轮报告：${(m.lastReply || '(无)').slice(0, 800)}
${milestones ? `里程碑进度：\n${milestones}\n` : ''}${gates.length ? `待裁决决策门：${gates.map((g) => g.question).join('；')}\n` : ''}${m.memory?.notes ? `记忆：\n${m.memory.notes.slice(0, 600)}\n` : ''}最近事件：
${snapshotEvents(m) || '(无)'}

工作区文件（${m.workspace || '未指定'}）：
${snapshotWorkspace(m.workspace).slice(0, 1500)}`
}

function parseSuggestions(raw: string): string[] {
  const out: string[] = []
  const push = (t: string): void => {
    const v = String(t || '').replace(/\s+/g, ' ').trim().slice(0, 300)
    if (v && !out.includes(v)) out.push(v)
  }
  const obj = extractJsonObject(raw)
  if (obj && Array.isArray(obj.suggestions)) {
    for (const x of obj.suggestions) {
      if (typeof x === 'string') push(x)
      else if (x && typeof x === 'object') push(String((x as Record<string, unknown>).text || ''))
      if (out.length >= LOOKAROUND_MAX_SUGGESTIONS) break
    }
    return out
  }
  // 兜底：按行解析 "- xxx" / "1. xxx"
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim()
    if (!t) continue
    const m = t.match(/^(?:[-*•]|\d+[.、)])\s*(.+)$/)
    if (m) push(m[1])
    if (out.length >= LOOKAROUND_MAX_SUGGESTIONS) break
  }
  return out
}

export interface LookAroundResult {
  ok: boolean
  suggestions?: MissionSuggestion[]
  error?: string
}

/** 只读巡检：生成建议并存入 mission.suggestions（status=new） */
export async function runLookAround(
  missionId: string,
  opts: { llm?: ResolvedLLM; signal?: AbortSignal; timeoutMs?: number } = {}
): Promise<LookAroundResult> {
  const m = loadMission(missionId)
  if (!m) return { ok: false, error: '任务不存在' }
  const llm = opts.llm || resolveMissionLLM(m)
  if (!llm) return { ok: false, error: '未配置可用模型' }
  try {
    const raw = await completeOnce(
      { ...llm, temperature: 0.4, max_tokens: 600 },
      '你是只读巡检助手：只根据给定的任务快照，给出最多 3 条具体、可立即执行的下一步建议（中文，每条一句话，说明做什么和为什么）。不要建议需要用户账号、密钥、付费的操作；不要编造快照里没有的文件或事实。只输出一行严格 JSON，不要 markdown 代码块：{"suggestions":["建议1","建议2"]}',
      lookAroundPrompt(m),
      { timeoutMs: opts.timeoutMs ?? 45_000, signal: opts.signal }
    )
    const texts = parseSuggestions(raw)
    if (!texts.length) return { ok: false, error: '巡检输出无法解析出建议' }
    const fresh = loadMission(missionId) || m
    const now = new Date().toISOString()
    const added: MissionSuggestion[] = texts.map((text) => ({
      id: `sug-${Date.now().toString(36)}-${randomUUID().slice(0, 5)}`,
      text,
      at: now,
      status: 'new',
    }))
    fresh.suggestions = [...added, ...(fresh.suggestions || [])].slice(0, MAX_SUGGESTIONS)
    fresh.notepad = { ...fresh.notepad, last_lookaround_at: now }
    saveMission(fresh)
    appendEvent(missionId, {
      type: 'suggestion',
      action: 'generated',
      count: added.length,
      items: texts,
    })
    return { ok: true, suggestions: added }
  } catch (e) {
    return { ok: false, error: (e as Error).message || String(e) }
  }
}

export interface SuggestionOpResult {
  ok: boolean
  error?: string
  mission?: Mission
}

/** 忽略一条建议 */
export function dismissSuggestion(missionId: string, suggestionId: string): SuggestionOpResult {
  const m = loadMission(missionId)
  if (!m) return { ok: false, error: '任务不存在' }
  const s = (m.suggestions || []).find((x) => x.id === suggestionId)
  if (!s) return { ok: false, error: '建议不存在' }
  s.status = 'dismissed'
  saveMission(m)
  appendEvent(missionId, { type: 'suggestion', action: 'dismissed', id: s.id })
  return { ok: true, mission: m }
}

/** 采纳一条建议：标记 adopted 并追加为验收项（subgoal） */
export function adoptSuggestion(missionId: string, suggestionId: string): SuggestionOpResult {
  const m = loadMission(missionId)
  if (!m) return { ok: false, error: '任务不存在' }
  const s = (m.suggestions || []).find((x) => x.id === suggestionId)
  if (!s) return { ok: false, error: '建议不存在' }
  s.status = 'adopted'
  if (!m.subgoals.includes(s.text)) m.subgoals.push(s.text)
  saveMission(m)
  appendEvent(missionId, { type: 'suggestion', action: 'adopted', id: s.id, text: s.text })
  appendEvent(missionId, { type: 'status', status: m.status, reason: `subgoal added: ${s.text}` })
  return { ok: true, mission: m }
}

/**
 * 定时巡检到期任务：active 且距上次巡检超过 4 小时（默认）；每次最多巡检 2 个任务。
 * 返回实际巡检过的任务 id。
 */
export async function runDueLookAround(
  now: Date = new Date(),
  opts: { intervalMs?: number; max?: number } = {}
): Promise<string[]> {
  const interval = opts.intervalMs ?? LOOKAROUND_INTERVAL_MS
  const max = opts.max ?? 2
  const due = listDueLookAround(now, interval)
  const done: string[] = []
  for (const m of due.slice(0, max)) {
    const r = await runLookAround(m.id)
    if (r.ok) done.push(m.id)
  }
  return done
}

function listDueLookAround(now: Date, intervalMs: number): Mission[] {
  return listMissions().filter((m) => {
    if (m.status !== 'active') return false
    const last = Date.parse(m.notepad?.last_lookaround_at || '')
    return !Number.isFinite(last) || now.getTime() - last >= intervalMs
  })
}
