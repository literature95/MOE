// Mission 存储：任务定义 ~/.moe/missions/<id>.json（原子写）+ 事件流 <id>.jsonl（append-only）
// 目录可用 MOE_MISSIONS_DIR 覆盖（测试隔离）
import fs from 'fs'
import os from 'os'
import path from 'path'
import { randomUUID } from 'crypto'
import { readJson, writeJson, sanitizeSessionId } from '../store/io'
import { normalizeHarnessProfileId } from '../harness/registry'
import {
  indexEvent,
  indexMission,
  queryMissionIndexStats,
  removeMissionIndex,
  clearMissionIndex,
  isMissionIndexAvailable,
} from './index-db'
import {
  normalizeAcceptance,
  normalizeAsk,
  normalizeBudget,
  normalizeDecisionGates,
  normalizeMemory,
  normalizeMilestones,
  normalizeNotepad,
  normalizeReport,
  normalizeSchedule,
  normalizeSuggestions,
  normalizeTier,
  normalizeTriggers,
  type Mission,
  type MissionEvent,
  type MissionLLM,
  type MissionStatus,
  MAX_REPLY_KEEP_CHARS,
} from './types'

const DEFAULT_DIR = path.join(os.homedir(), '.moe', 'missions')

export function getMissionsDir(): string {
  return process.env.MOE_MISSIONS_DIR || DEFAULT_DIR
}

export function missionId(): string {
  return `m-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`
}

function missionFile(id: string): string {
  return path.join(getMissionsDir(), `${sanitizeSessionId(id)}.json`)
}

function eventsFile(id: string): string {
  return path.join(getMissionsDir(), `${sanitizeSessionId(id)}.jsonl`)
}

function safeLoad(id: string): Mission | null {
  const f = missionFile(id)
  if (!fs.existsSync(f)) return null
  const raw = readJson<Mission | null>(f, null)
  if (!raw || typeof raw !== 'object' || !raw.id) return null
  // 兼容旧 JSON：新字段缺省补齐/归一化（不回写磁盘，保存时自然落盘）
  if (raw.report !== undefined) raw.report = normalizeReport(raw.report)
  if (raw.ask !== undefined) raw.ask = normalizeAsk(raw.ask)
  raw.decisionGates = normalizeDecisionGates(raw.decisionGates) || []
  if (raw.memory !== undefined) raw.memory = normalizeMemory(raw.memory)
  raw.suggestions = normalizeSuggestions(raw.suggestions) || []
  raw.triggers = normalizeTriggers(raw.triggers) || []
  return raw
}

export function loadMission(id: string): Mission | null {
  if (!id) return null
  return safeLoad(id)
}

export function saveMission(m: Mission): void {
  m.updatedAt = new Date().toISOString()
  writeJson(missionFile(m.id), m)
  indexMission(m)
}

export function deleteMission(id: string): boolean {
  const f = missionFile(id)
  const e = eventsFile(id)
  let removed = false
  try {
    if (fs.existsSync(f)) {
      fs.unlinkSync(f)
      removed = true
    }
  } catch (_e) {
    /* 忽略 */
  }
  try {
    if (fs.existsSync(e)) fs.unlinkSync(e)
  } catch (_e) {
    /* 忽略 */
  }
  removeMissionIndex(id)
  return removed
}

export function listMissions(): Mission[] {
  const dir = getMissionsDir()
  if (!fs.existsSync(dir)) return []
  const out: Mission[] = []
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.json')) continue
    const m = safeLoad(name.slice(0, -5))
    if (m) out.push(m)
  }
  out.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
  return out
}

export function appendEvent(id: string, event: MissionEvent): void {
  const dir = getMissionsDir()
  fs.mkdirSync(dir, { recursive: true })
  const full: MissionEvent = { at: new Date().toISOString(), ...event }
  const line = JSON.stringify(full) + '\n'
  try {
    fs.appendFileSync(eventsFile(id), line, 'utf-8')
  } catch (_e) {
    /* 事件流失败不影响主流程 */
  }
  indexEvent(id, full)
}

export function readEvents(id: string, limit?: number): MissionEvent[] {
  const f = eventsFile(id)
  if (!fs.existsSync(f)) return []
  let text = ''
  try {
    text = fs.readFileSync(f, 'utf-8')
  } catch (_e) {
    return []
  }
  const lines = text.split('\n').filter(Boolean)
  const slice = typeof limit === 'number' && limit > 0 ? lines.slice(-limit) : lines
  const out: MissionEvent[] = []
  for (const l of slice) {
    try {
      out.push(JSON.parse(l) as MissionEvent)
    } catch (_e) {
      /* 跳过坏行 */
    }
  }
  return out
}

/** 归一化协作专家列表：去重、过滤空值；同时兼容旧单专家字段 expertId */
export function normalizeExpertIds(expertIds?: unknown, expertId?: unknown): string[] {
  const out: string[] = []
  const add = (v: unknown): void => {
    if (typeof v !== 'string') return
    const s = v.trim()
    if (s && !out.includes(s)) out.push(s)
  }
  if (Array.isArray(expertIds)) expertIds.forEach(add)
  add(expertId)
  return out
}

export interface CreateMissionInput {
  id?: string
  title?: string
  objective: string
  parentId?: string
  expertId?: string
  expertIds?: string[]
  acceptance?: unknown
  schedule?: unknown
  budget?: unknown
  permissionTier?: unknown
  workspace?: string
  llm?: MissionLLM
  subgoals?: string[]
  milestones?: unknown
  memory?: unknown
  triggers?: unknown
  /** 创建后直接激活（默认 true；draft=true 时仅保存为草稿） */
  draft?: boolean
  /** Harness 选型（writing/research/code/general）；缺省按目标自动选型 */
  harnessProfile?: string
}

export function createMission(input: CreateMissionInput): Mission {
  const objective = String(input.objective || '').trim()
  if (!objective) throw new Error('objective is required')
  const now = new Date().toISOString()
  const schedule = normalizeSchedule(input.schedule)
  const title = String(input.title || '').trim() || objective.slice(0, 40)
  const expertIds = normalizeExpertIds(input.expertIds, input.expertId)
  const m: Mission = {
    id: input.id || missionId(),
    parentId: input.parentId || undefined,
    expertId: expertIds[0] || undefined,
    expertIds: expertIds.length ? expertIds : undefined,
    title,
    objective,
    acceptance: normalizeAcceptance(input.acceptance, objective),
    schedule,
    budget: normalizeBudget(input.budget),
    permissionTier: normalizeTier(input.permissionTier),
    workspace: input.workspace || undefined,
    llm: input.llm || undefined,
    status: input.draft ? 'draft' : 'active',
    turnsUsed: 0,
    subgoals: Array.isArray(input.subgoals) ? input.subgoals.map(String) : [],
    milestones: normalizeMilestones(input.milestones),
    artifacts: [],
    decisionGates: [],
    memory: normalizeMemory(input.memory),
    suggestions: [],
    triggers: normalizeTriggers(input.triggers) || [],
    notepad: {},
    createdAt: now,
    updatedAt: now,
  }
  const hp = normalizeHarnessProfileId(input.harnessProfile)
  if (hp) m.harnessProfile = hp
  if (!input.draft) {
    m.nextRunAt = schedule.kind === 'once' && schedule.at ? schedule.at : now
  }
  saveMission(m)
  appendEvent(m.id, { type: 'status', status: m.status, reason: input.draft ? 'draft' : 'created' })
  appendEvent(m.id, {
    type: 'milestone',
    id: 'created',
    label: input.draft ? '创建任务草稿' : input.parentId ? '创建子 Agent 任务' : '创建专家任务',
    stage: '起点',
    kind: 'manual',
    unit: '',
  })
  return m
}

export interface UpdateMissionPatch {
  title?: string
  objective?: string
  expertId?: string | null
  expertIds?: string[]
  acceptance?: unknown
  schedule?: unknown
  budget?: unknown
  permissionTier?: unknown
  workspace?: string | null
  llm?: MissionLLM | null
  subgoals?: string[]
  milestones?: unknown
  memory?: unknown
  triggers?: unknown
  notepad?: Record<string, string>
  artifacts?: string[]
}

/** 字段级更新（接受合同/计划/预算会重新归一化；不改变运行状态） */
export function updateMission(id: string, patch: UpdateMissionPatch): Mission | null {
  const m = loadMission(id)
  if (!m) return null
  if (patch.title !== undefined) m.title = String(patch.title).trim() || m.title
  if (patch.objective !== undefined && String(patch.objective).trim()) {
    m.objective = String(patch.objective).trim()
  }
  if (patch.expertIds !== undefined || patch.expertId !== undefined) {
    const ids = patch.expertIds !== undefined
      ? normalizeExpertIds(patch.expertIds, patch.expertId ?? undefined)
      : patch.expertId === null
        ? []
        : normalizeExpertIds(m.expertIds, patch.expertId)
    m.expertId = ids[0] || undefined
    m.expertIds = ids.length ? ids : undefined
  }
  if (patch.acceptance !== undefined) {
    // 保留旧 gate 的运行态（按 id 对齐），避免编辑合同时丢掉冻结快照与失败计数
    const prev = m.acceptance?.gates || []
    const next = normalizeAcceptance(patch.acceptance, m.objective)
    for (const g of next.gates) {
      const old = prev.find((p) => p.id === g.id)
      if (!old) continue
      if (!g.frozenSnapshot && old.frozenSnapshot) g.frozenSnapshot = old.frozenSnapshot
      if (g.consecutiveFailures === undefined && old.consecutiveFailures !== undefined) {
        g.consecutiveFailures = old.consecutiveFailures
      }
    }
    m.acceptance = next
  }
  if (patch.schedule !== undefined) m.schedule = normalizeSchedule(patch.schedule)
  if (patch.budget !== undefined) m.budget = normalizeBudget(patch.budget)
  if (patch.permissionTier !== undefined) m.permissionTier = normalizeTier(patch.permissionTier)
  if (patch.workspace !== undefined) m.workspace = patch.workspace || undefined
  if (patch.llm !== undefined) m.llm = patch.llm || undefined
  if (patch.subgoals !== undefined) m.subgoals = patch.subgoals.map(String)
  if (patch.milestones !== undefined) m.milestones = normalizeMilestones(patch.milestones)
  if (patch.memory !== undefined) m.memory = normalizeMemory(patch.memory)
  if (patch.triggers !== undefined) m.triggers = normalizeTriggers(patch.triggers) || []
  if (patch.notepad !== undefined) m.notepad = normalizeNotepad(patch.notepad)
  if (patch.artifacts !== undefined) m.artifacts = patch.artifacts.map(String)
  saveMission(m)
  return m
}

/** 重建 SQLite 索引（清空后从 JSON 文件全量回填）；node:sqlite 不可用时返回 available=false */
export function rebuildMissionIndex(): { available: boolean; missions: number; events: number } {
  if (!isMissionIndexAvailable()) return { available: false, missions: 0, events: 0 }
  clearMissionIndex()
  const missions = listMissions()
  let events = 0
  for (const m of missions) {
    indexMission(m)
    for (const ev of readEvents(m.id)) {
      indexEvent(m.id, ev)
      events++
    }
  }
  return { available: true, missions: missions.length, events }
}

export interface MissionStats {
  total: number
  byStatus: Record<string, number>
  events: number
  /** 统计来源：sqlite=索引命中；json=降级按文件统计 */
  index: 'sqlite' | 'json'
}

/** 任务统计：SQLite 索引可用且与文件数一致时读索引，否则重建/降级按 JSON 统计 */
export function getMissionStats(): MissionStats {
  const missions = listMissions()
  const byStatus: Record<string, number> = {}
  for (const m of missions) byStatus[m.status] = (byStatus[m.status] || 0) + 1
  if (isMissionIndexAvailable()) {
    let idx = queryMissionIndexStats()
    if (idx.total !== missions.length) {
      rebuildMissionIndex()
      idx = queryMissionIndexStats()
    }
    if (idx.available && idx.total === missions.length) {
      return { total: missions.length, byStatus, events: idx.events, index: 'sqlite' }
    }
  }
  let events = 0
  for (const m of missions) events += readEvents(m.id).length
  return { total: missions.length, byStatus, events, index: 'json' }
}

export function setMissionStatus(
  m: Mission,
  status: MissionStatus,
  reason?: string
): Mission {
  m.status = status
  if (reason !== undefined) m.pausedReason = reason || undefined
  saveMission(m)
  appendEvent(m.id, { type: 'status', status, reason: reason || '' })
  return m
}

export function trimReply(text: string): string {
  const t = String(text || '').trim()
  return t.length <= MAX_REPLY_KEEP_CHARS ? t : t.slice(0, MAX_REPLY_KEEP_CHARS) + '\n...(截断)'
}
