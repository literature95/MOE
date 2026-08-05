// Layer 9 turn 级持久化（见 TURN-BASED-LOOP.md §14）：独立于 memoryMode 的 save point（崩溃恢复）
// 文件结构：{ id, turns[], activeTurn|null, summary|null }；旧版纯数组格式读取时归一化兼容
import path from 'path'
import os from 'os'
import { readJson, writeJson, sanitizeSessionId } from './io'
import type { TurnMessage } from '../types'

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
}

export function sessionsDir(dir?: string): string {
  return dir || path.join(os.homedir(), '.moe-agent', 'sessions')
}

export function sessionPath(sessionId: string, dir?: string): string {
  return path.join(sessionsDir(dir), `${sanitizeSessionId(sessionId)}.json`)
}

export function emptySession(id: string): SessionFile {
  return { id, turns: [], activeTurn: null, summary: null }
}

// 读取会话文件；旧版纯消息数组格式归一化为单条已完成 turn
export function readSessionFile(sessionId: string, dir?: string): SessionFile {
  const raw = readJson<unknown>(sessionPath(sessionId, dir), null)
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
  }
}

function writeSessionFile(sessionId: string, file: SessionFile, dir?: string): void {
  writeJson(sessionPath(sessionId, dir), file)
}

// 每次 turn 开始：写 activeTurn（进程崩溃时遗留现场，§14.1）
export function saveActiveTurn(
  sessionId: string,
  n: number,
  messages: TurnMessage[],
  dir?: string
): void {
  const f = readSessionFile(sessionId, dir)
  f.activeTurn = { n, messages, startedAt: new Date().toISOString() }
  writeSessionFile(sessionId, f, dir)
}

// 每次 turn_end：完成 turn 落盘 + 清 activeTurn（§14.1）
export function saveTurn(
  sessionId: string,
  n: number,
  messages: TurnMessage[],
  toolResults: unknown[] = [],
  dir?: string
): void {
  const f = readSessionFile(sessionId, dir)
  f.turns.push({ n, messages, toolResults, completedAt: new Date().toISOString() })
  f.activeTurn = null
  writeSessionFile(sessionId, f, dir)
}

// 压缩摘要（Layer 7 产物）随会话持久化，恢复时直接复用（§14.2）
export function saveSummary(sessionId: string, text: string, dir?: string): void {
  const f = readSessionFile(sessionId, dir)
  f.summary = { text, at: new Date().toISOString() }
  writeSessionFile(sessionId, f, dir)
}

export function clearActiveTurn(sessionId: string, dir?: string): void {
  const f = readSessionFile(sessionId, dir)
  if (f.activeTurn) {
    f.activeTurn = null
    writeSessionFile(sessionId, f, dir)
  }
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
