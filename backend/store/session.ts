// Layer 9 turn 级持久化（见 TURN-BASED-LOOP.md §14）：独立于 memoryMode 的 save point（崩溃恢复）
// T2.5 JSONL 会话存储：新会话写入 append-only JSONL（<id>.jsonl）——每次事件一行，崩溃不损坏；
// 旧版 <id>.json 快照格式仍可读（向后兼容，已有会话不迁移）。
// JSONL 事件行：{"t":"meta"|"active"|"turn"|"summary"|"usage", ...}；读取重放还原 SessionFile。
import fs from 'fs'
import path from 'path'
import os from 'os'
import { readJson, writeJson, sanitizeSessionId } from './io'
import type { TurnMessage } from '../types'
import type { SessionUsage } from '../models/usage'

export interface SessionTurn {
  n: number
  messages: TurnMessage[]
  toolResults: unknown[]
  completedAt: string
}

export interface ActiveTurn {
  n: number
  messages: TurnMessage[]
  startedAt: string
}

export interface SessionFile {
  id: string
  turns: SessionTurn[]
  activeTurn: ActiveTurn | null
  summary: { text: string; at: string } | null
  usage?: SessionUsage | null // T1.2 会话级用量（含 costUsd），sessionId 匹配校验在读取方
  // T2.5 权限模式持久化：崩溃恢复时从会话文件还原（不依赖前端状态），与 usage 同属"恢复联动"
  permissionMode?: string | null
}

export interface SessionMeta {
  exists: boolean
  size: number
  turnCount: number
  turnCountApprox: boolean
  lastMessage: TurnMessage | null
  summary: { text: string; at: string } | null
  usage: SessionUsage | null
  permissionMode: string | null
}

// 尾部懒加载块大小：列表/搜索场景只读文件头部 + 尾部这一段（大文件不全量读取）
const TAIL_BYTES = 512 * 1024

type SessionEvent =
  | { t: 'meta'; id: string; at: string }
  | { t: 'active'; n: number; messages: TurnMessage[]; at: string }
  | { t: 'turn'; n: number; messages: TurnMessage[]; toolResults: unknown[]; at: string }
  | { t: 'summary'; text: string; at: string }
  | { t: 'usage'; usage: SessionUsage; at: string }
  | { t: 'permission'; mode: string; at: string }

export function sessionsDir(dir?: string): string {
  return dir || path.join(os.homedir(), '.moe-agent', 'sessions')
}

// 规范新路径：JSONL
export function sessionPath(sessionId: string, dir?: string): string {
  return path.join(sessionsDir(dir), `${sanitizeSessionId(sessionId)}.jsonl`)
}

// 旧版快照路径
export function legacySessionPath(sessionId: string, dir?: string): string {
  return path.join(sessionsDir(dir), `${sanitizeSessionId(sessionId)}.json`)
}

// 解析实际文件：优先 .jsonl（新格式），其次 .json（旧格式），都无 → 新 .jsonl
export function resolveSessionPath(sessionId: string, dir?: string): string {
  const base = sessionsDir(dir)
  const id = sanitizeSessionId(sessionId)
  const jsonl = path.join(base, `${id}.jsonl`)
  if (fs.existsSync(jsonl)) return jsonl
  const json = path.join(base, `${id}.json`)
  if (fs.existsSync(json)) return json
  return jsonl
}

export function emptySession(id: string): SessionFile {
  return { id, turns: [], activeTurn: null, summary: null, permissionMode: null }
}

// ===== JSONL 写入（append-only）=====

function appendEvent(sessionId: string, ev: SessionEvent, dir?: string): void {
  const p = sessionPath(sessionId, dir)
  fs.mkdirSync(path.dirname(p), { recursive: true })
  // 首行 meta：只在新文件时写入（含空文件）
  if (!fs.existsSync(p) || fs.statSync(p).size === 0) {
    fs.appendFileSync(p, JSON.stringify({ t: 'meta', id: sessionId, at: new Date().toISOString() }) + '\n', 'utf-8')
  }
  fs.appendFileSync(p, JSON.stringify(ev) + '\n', 'utf-8')
}

// ===== JSONL 重放 =====

function replayJsonl(text: string, id: string): SessionFile {
  const f = emptySession(id)
  for (const line of text.split('\n')) {
    const t = line.trim()
    if (!t) continue
    let ev: SessionEvent
    try {
      ev = JSON.parse(t) as SessionEvent
    } catch {
      continue // 忽略损坏行（追加写入不会出现，但防御）
    }
    if (ev.t === 'active') {
      // 空 messages 事件 = 显式清除恢复点
      f.activeTurn = ev.messages.length ? { n: ev.n, messages: ev.messages, startedAt: ev.at } : null
    } else if (ev.t === 'turn') {
      f.turns.push({ n: ev.n, messages: ev.messages, toolResults: ev.toolResults || [], completedAt: ev.at })
      f.activeTurn = null
    } else if (ev.t === 'summary') {
      f.summary = { text: ev.text, at: ev.at }
    } else if (ev.t === 'usage') {
      f.usage = ev.usage
    } else if (ev.t === 'permission') {
      f.permissionMode = ev.mode
    }
  }
  return f
}

// ===== 读取 =====

// 读取会话文件（全量重放）；旧版 .json 快照/纯数组格式归一化兼容
export function readSessionFile(sessionId: string, dir?: string): SessionFile {
  const jsonl = sessionPath(sessionId, dir)
  if (fs.existsSync(jsonl)) {
    try {
      const raw = fs.readFileSync(jsonl, 'utf-8')
      return replayJsonl(raw, sessionId)
    } catch {
      return emptySession(sessionId)
    }
  }
  const json = legacySessionPath(sessionId, dir)
  if (!fs.existsSync(json)) return emptySession(sessionId)
  const raw = readJson<unknown>(json, null)
  if (raw === null) return emptySession(sessionId)
  if (Array.isArray(raw)) {
    return {
      id: sessionId,
      turns: [{ n: 1, messages: raw as TurnMessage[], toolResults: [], completedAt: new Date().toISOString() }],
      activeTurn: null,
      summary: null,
    }
  }
  const s = raw as Partial<SessionFile>
  return {
    id: s.id || sessionId,
    turns: Array.isArray(s.turns) ? (s.turns as SessionTurn[]) : [],
    activeTurn: s.activeTurn ?? null,
    summary: s.summary ?? null,
    usage: s.usage ?? null,
    permissionMode: s.permissionMode ?? null,
  }
}

// T2.5 懒加载元数据：只读文件头部 + 尾部块（列表/搜索场景不全量读取大文件）
export function readSessionMeta(sessionId: string, dir?: string): SessionMeta {
  const p = resolveSessionPath(sessionId, dir)
  try {
    const stat = fs.statSync(p)
    const isJsonl = p.endsWith('.jsonl')
    if (!isJsonl) {
      // 旧格式：全量读（历史会话文件），归一化出元数据
      const f = readSessionFile(sessionId, dir)
      const lastTurn = f.turns.length ? f.turns[f.turns.length - 1] : null
      const last = lastTurn ? lastTurn.messages[lastTurn.messages.length - 1] : null
      return {
        exists: true,
        size: stat.size,
        turnCount: f.turns.length,
        turnCountApprox: false,
        lastMessage: last,
        summary: f.summary,
        usage: f.usage ?? null,
        permissionMode: f.permissionMode ?? null,
      }
    }
    // JSONL：头块（meta）+ 尾块（turn 事件统计）
    const headLen = Math.min(4096, stat.size)
    const tailLen = Math.min(TAIL_BYTES, stat.size)
    const fd = fs.openSync(p, 'r')
    const headBuf = Buffer.alloc(headLen)
    const tailBuf = Buffer.alloc(tailLen)
    if (headLen > 0) fs.readSync(fd, headBuf, 0, headLen, 0)
    if (tailLen > 0) fs.readSync(fd, tailBuf, 0, tailLen, Math.max(0, stat.size - tailLen))
    fs.closeSync(fd)
    const head = headBuf.toString('utf-8')
    const tail = tailBuf.toString('utf-8')
    // 尾部块首行可能是超长行的中间部分：从第一个换行后开始（无换行 = 无完整行，整块视为无效）
    const nl = tail.indexOf('\n')
    const tailStart = nl >= 0 ? nl + 1 : tail.length
    const tailFull = tail.slice(tailStart)
    const approximate = stat.size > TAIL_BYTES
    let turnCount = 0
    let summary: { text: string; at: string } | null = null
    let usage: SessionUsage | null = null
    let lastMessage: TurnMessage | null = null
    let permissionMode: string | null = null
    for (const line of tailFull.split('\n')) {
      const t = line.trim()
      if (!t) continue
      let ev: SessionEvent
      try {
        ev = JSON.parse(t) as SessionEvent
      } catch {
        continue
      }
      if (ev.t === 'turn') {
        turnCount++
        const msgs = ev.messages || []
        if (msgs.length) lastMessage = msgs[msgs.length - 1]
      } else if (ev.t === 'summary') {
        summary = { text: ev.text, at: ev.at }
      } else if (ev.t === 'usage') {
        usage = ev.usage
      } else if (ev.t === 'permission') {
        permissionMode = ev.mode
      }
    }
    return {
      exists: true,
      size: stat.size,
      turnCount,
      turnCountApprox: approximate,
      lastMessage,
      summary,
      usage,
      permissionMode,
    }
  } catch {
    return { exists: false, size: 0, turnCount: 0, turnCountApprox: false, lastMessage: null, summary: null, usage: null, permissionMode: null }
  }
}

// 会话文件是否存在（router 区分活跃会话与空/过期 sessionId）
export function sessionFileExists(sessionId: string, dir?: string): boolean {
  return fs.existsSync(sessionPath(sessionId, dir)) || fs.existsSync(legacySessionPath(sessionId, dir))
}

// ===== 写入 =====

// 每次 turn 开始：append active 事件（进程崩溃时遗留现场，§14.1；JSONL 无读-改-写竞态）
export function saveActiveTurn(
  sessionId: string,
  n: number,
  messages: TurnMessage[],
  dir?: string
): void {
  appendEvent(sessionId, { t: 'active', n, messages, at: new Date().toISOString() }, dir)
}

// 每次 turn_end：append turn 事件（§14.1；清 activeTurn 由重放语义完成）
export function saveTurn(
  sessionId: string,
  n: number,
  messages: TurnMessage[],
  toolResults: unknown[] = [],
  dir?: string
): void {
  appendEvent(sessionId, { t: 'turn', n, messages, toolResults, at: new Date().toISOString() }, dir)
}

// 压缩摘要（Layer 7 产物）随会话持久化，恢复时直接复用（§14.2）
export function saveSummary(sessionId: string, text: string, dir?: string): void {
  appendEvent(sessionId, { t: 'summary', text, at: new Date().toISOString() }, dir)
}

// T1.2 会话用量落盘：append usage 事件（读取方取最后一次；sessionId 供恢复时防串号校验）
export function saveSessionUsage(sessionId: string, usage: SessionUsage, dir?: string): void {
  appendEvent(
    sessionId,
    { t: 'usage', usage: { ...usage, sessionId, updatedAt: new Date().toISOString() }, at: new Date().toISOString() },
    dir
  )
}

// T2.5 权限模式持久化：append permission 事件（读取方取最后一次；resume 时从文件还原，不依赖前端状态）
export function savePermissionMode(sessionId: string, mode: string, dir?: string): void {
  appendEvent(sessionId, { t: 'permission', mode, at: new Date().toISOString() }, dir)
}

export function clearActiveTurn(sessionId: string, dir?: string): void {
  appendEvent(sessionId, { t: 'active', n: 0, messages: [], at: new Date().toISOString() }, dir)
}

// §14.2 恢复状态：activeTurn 存在（崩溃遗留）→ resumeAvailable + 最后一条消息
export function getResumeStatus(
  sessionId: string,
  dir?: string
): { resumeAvailable: boolean; turnN: number; lastMessage: TurnMessage | null } {
  const f = readSessionFile(sessionId, dir)
  if (!f.activeTurn) return { resumeAvailable: false, turnN: 0, lastMessage: null }
  const msgs = f.activeTurn.messages || []
  return { resumeAvailable: true, turnN: f.activeTurn.n, lastMessage: msgs.length ? msgs[msgs.length - 1] : null }
}
