// 任务分层记忆（P2-6）：人设（persona，稳定约束）+ 记忆（notes，沉淀的事实/偏好/教训）。
// 支持写入、整理（LLM 归并去重，整理前保存 previous 快照）、撤销（恢复上一份快照）。
// 与 notepad 分工：notepad 存临时游标/进度，memory 存跨轮长期有效的信息。
import { completeOnce, extractJsonObject } from './judge'
import { resolveMissionLLM, type ResolvedLLM } from './llm'
import { appendEvent, listMissions, loadMission, saveMission } from './store'
import { MAX_MEMORY_CHARS, type Mission, type MissionMemory } from './types'

export type MemoryKey = 'persona' | 'notes'

export interface MemoryOpResult {
  ok: boolean
  error?: string
  mission?: Mission
}

export function getMemory(m: Mission): MissionMemory {
  return m.memory || {}
}

/** 写入人设/记忆（覆盖式；同时记录 updatedAt 供整理任务判断是否有新内容） */
export function setMemory(missionId: string, key: MemoryKey, value: string): MemoryOpResult {
  const m = loadMission(missionId)
  if (!m) return { ok: false, error: '任务不存在' }
  if (key !== 'persona' && key !== 'notes') return { ok: false, error: 'key 只能是 persona 或 notes' }
  const now = new Date().toISOString()
  const mem: MissionMemory = { ...(m.memory || {}) }
  const val = String(value ?? '').slice(0, MAX_MEMORY_CHARS)
  mem[key] = val
  mem.updatedAt = now
  m.memory = mem
  saveMission(m)
  appendEvent(missionId, { type: 'memory', action: 'set', key, chars: val.length })
  return { ok: true, mission: m }
}

/** 撤销上一次记忆整理：恢复 previous 快照（persona/notes）并清空 previous */
export function undoMemory(missionId: string): MemoryOpResult {
  const m = loadMission(missionId)
  if (!m) return { ok: false, error: '任务不存在' }
  const prev = m.memory?.previous
  if (!prev) return { ok: false, error: '没有可撤销的记忆整理' }
  const now = new Date().toISOString()
  const mem: MissionMemory = { ...(m.memory || {}) }
  if (prev.persona !== undefined) mem.persona = prev.persona
  else delete mem.persona
  if (prev.notes !== undefined) mem.notes = prev.notes
  else delete mem.notes
  delete mem.previous
  mem.updatedAt = now
  m.memory = mem
  saveMission(m)
  appendEvent(missionId, { type: 'memory', action: 'undo', restoredFrom: prev.at, reason: prev.reason })
  return { ok: true, mission: m }
}

/** 记忆是否在上次整理后有改动（且非空） */
export function memoryDirtySinceUpkeep(m: Mission): boolean {
  const mem = m.memory
  if (!mem || (!mem.persona && !mem.notes)) return false
  if (!mem.lastUpkeepAt) return true
  const upd = Date.parse(mem.updatedAt || '')
  const upk = Date.parse(mem.lastUpkeepAt)
  if (!Number.isFinite(upd)) return true
  if (!Number.isFinite(upk)) return true
  return upd > upk
}

export interface UpkeepResult {
  ok: boolean
  updated?: boolean
  skipped?: string
  error?: string
  notes?: string
}

function memoryUpkeepPrompt(m: Mission): string {
  const mem = m.memory || {}
  return `任务目标：${m.objective}
${mem.persona ? `当前人设与约束：\n${mem.persona}\n` : ''}
当前记忆（待整理）：
${mem.notes || '(空)'}

请整理这份记忆：
1. 合并重复条目，删除一次性/已过期/临时进度类信息（临时进度应放 notepad，不属于记忆）。
2. 保留长期有效的事实、偏好、约束、教训；不要编造未出现的信息。
3. 用简短条目（每行一条，以「- 」开头）输出整理后的记忆，总长不超过 3000 字。
只输出一行严格 JSON，不要 markdown 代码块：{"notes":"整理后的记忆","persona":"仅当人设需要收紧时给出，否则留空"}`
}

/**
 * 整理记忆：调用 LLM 归并去重；整理前把旧值存入 previous（供撤销）。
 * 内容无变化时只更新 lastUpkeepAt。
 */
export async function runMemoryUpkeep(
  missionId: string,
  opts: { llm?: ResolvedLLM; signal?: AbortSignal; reason?: string; timeoutMs?: number } = {}
): Promise<UpkeepResult> {
  const m = loadMission(missionId)
  if (!m) return { ok: false, error: '任务不存在' }
  const mem = m.memory
  if (!mem || (!mem.persona && !mem.notes)) return { ok: true, updated: false, skipped: 'empty' }
  const llm = opts.llm || resolveMissionLLM(m)
  if (!llm) return { ok: false, error: '未配置可用模型' }
  const now = new Date().toISOString()
  try {
    const raw = await completeOnce(
      { ...llm, temperature: 0.2, max_tokens: 1200 },
      '你是任务记忆整理助手，只输出 JSON。',
      memoryUpkeepPrompt(m),
      { timeoutMs: opts.timeoutMs ?? 60_000, signal: opts.signal }
    )
    const parsed = extractJsonObject(raw)
    let nextNotes = mem.notes
    let nextPersona = mem.persona
    if (parsed && typeof parsed.notes === 'string' && parsed.notes.trim()) {
      nextNotes = parsed.notes.trim().slice(0, MAX_MEMORY_CHARS)
      if (typeof parsed.persona === 'string' && parsed.persona.trim()) {
        nextPersona = parsed.persona.trim().slice(0, MAX_MEMORY_CHARS)
      }
    } else if (!parsed && raw.trim()) {
      // 模型没按 JSON 输出：把纯文本当作整理后的记忆（保守兜底）
      nextNotes = raw.trim().slice(0, MAX_MEMORY_CHARS)
    }
    const changed = nextNotes !== mem.notes || nextPersona !== mem.persona
    const fresh = loadMission(missionId) || m
    const cur: MissionMemory = { ...(fresh.memory || {}) }
    if (changed) {
      cur.previous = {
        at: now,
        reason: opts.reason || '记忆整理',
        ...(mem.persona !== undefined ? { persona: mem.persona } : {}),
        ...(mem.notes !== undefined ? { notes: mem.notes } : {}),
      }
      cur.persona = nextPersona
      cur.notes = nextNotes
      cur.updatedAt = now
    }
    cur.lastUpkeepAt = now
    fresh.memory = cur
    saveMission(fresh)
    appendEvent(missionId, {
      type: 'memory',
      action: 'upkeep',
      changed,
      beforeChars: (mem.notes || '').length,
      afterChars: (nextNotes || '').length,
      reason: opts.reason || '记忆整理',
    })
    return { ok: true, updated: changed, notes: nextNotes }
  } catch (e) {
    return { ok: false, error: (e as Error).message || String(e) }
  }
}

/**
 * 定时整理到期任务：记忆在上次整理后有改动、且距上次整理超过 minIntervalMs（默认 12 小时）的任务。
 * 返回实际整理过的任务 id。
 */
export async function runDueMemoryUpkeep(
  now: Date = new Date(),
  opts: { minIntervalMs?: number; max?: number } = {}
): Promise<string[]> {
  const minInterval = opts.minIntervalMs ?? 12 * 3600 * 1000
  const max = opts.max ?? 3
  const due = listMissions().filter((m) => {
    if (m.status !== 'active' && m.status !== 'waiting') return false
    if (!memoryDirtySinceUpkeep(m)) return false
    const last = Date.parse(m.memory?.lastUpkeepAt || '')
    return !Number.isFinite(last) || now.getTime() - last >= minInterval
  })
  const done: string[] = []
  for (const m of due.slice(0, max)) {
    const r = await runMemoryUpkeep(m.id, { reason: '定时整理记忆' })
    if (r.ok && r.updated) done.push(m.id)
  }
  return done
}
