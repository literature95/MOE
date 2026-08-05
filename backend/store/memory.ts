// 会话记忆存储：照搬 backend/store/memory.py
// 路径不变：~/.moe-agent/sessions/<sessionId>.json（数据兼容性）
import fs from 'fs'
import path from 'path'
import os from 'os'
import { readJson, writeJson, sanitizeSessionId } from './io'

const _MAX_BYTES = 1_048_576 // 1MB
const _SESSIONS_DIR = path.join(os.homedir(), '.moe-agent', 'sessions')

export interface ChatMessage {
  role: string
  content?: string
  [key: string]: unknown
}

interface SessionInfo {
  id: string
  updated_at: string
  size: number
  turn_count: number
}

interface MemoryUsage {
  used_bytes: number
  capacity_bytes: number
  percent: number
  turn_count: number
}

function _sessionPath(sessionId: string, dir?: string): string {
  const d = dir || _SESSIONS_DIR
  fs.mkdirSync(d, { recursive: true })
  return path.join(d, `${sanitizeSessionId(sessionId)}.json`)
}

// 格式感知归一化：Layer 9 结构化文件（{turns, activeTurn, summary}）→ 当前上下文消息
// 优先级：activeTurn.messages（崩溃现场）→ 最后一条已完成 turn → 旧版纯数组
function normalizeSessionMessages(raw: unknown): ChatMessage[] {
  if (Array.isArray(raw)) return raw
  if (raw && typeof raw === 'object') {
    const s = raw as { activeTurn?: { messages?: ChatMessage[] }; turns?: Array<{ messages?: ChatMessage[] }> }
    if (Array.isArray(s.activeTurn?.messages)) return s.activeTurn.messages
    if (Array.isArray(s.turns) && s.turns.length) {
      const last = s.turns[s.turns.length - 1]
      if (Array.isArray(last.messages)) return last.messages
    }
  }
  return []
}

// 会话文件是否存在（用于 router 区分「活跃会话」与「空/过期 sessionId」）
function sessionExists(sessionId: string): boolean {
  if (!sessionId) return false
  return fs.existsSync(_sessionPath(sessionId))
}

function _turnCount(messages: unknown[]): number {
  if (!Array.isArray(messages)) return 0
  return messages.filter((m) => m && (m as ChatMessage).role === 'user').length
}

function saveMessages(sessionId: string, messages: ChatMessage[], dir?: string): void {
  const p = _sessionPath(sessionId, dir)
  let msgs = [...messages]
  let raw = JSON.stringify(msgs)
  while (Buffer.byteLength(raw, 'utf-8') > _MAX_BYTES && msgs.length > 1) {
    msgs.shift()
    raw = JSON.stringify(msgs)
  }
  // 原子写：临时文件 + fs.renameSync，避免写一半崩溃导致会话文件损坏（记忆「消失」）
  // Layer 9 兼容：已存在结构化文件时保持结构（保留 turns/summary），否则写旧版纯数组
  const existing = readJson<unknown>(p, null)
  if (existing && typeof existing === 'object' && !Array.isArray(existing)) {
    const e = existing as { id?: string; summary?: { text?: string; at?: string } | null }
    writeJson(p, {
      id: e.id || sessionId,
      turns: [{ n: 1, messages: msgs, completedAt: new Date().toISOString() }],
      activeTurn: null,
      summary: e.summary ?? null,
    })
    return
  }
  writeJson(p, msgs)
}

function loadMessages(sessionId: string, dir?: string): ChatMessage[] {
  return normalizeSessionMessages(readJson<unknown>(_sessionPath(sessionId, dir), null))
}

function listSessions(): SessionInfo[] {
  if (!fs.existsSync(_SESSIONS_DIR)) return []
  const sessions: SessionInfo[] = []
  let entries: { name: string; full: string; mtime: number }[]
  try {
    entries = fs.readdirSync(_SESSIONS_DIR).map((name) => {
      const full = path.join(_SESSIONS_DIR, name)
      const stat = fs.statSync(full)
      return { name, full, mtime: stat.mtimeMs }
    })
  } catch (_e) {
    return []
  }
  // 按 mtime 倒序
  entries.sort((a, b) => b.mtime - a.mtime)
  for (const entry of entries) {
    if (!entry.name.endsWith('.json')) continue
    try {
      const stat = fs.statSync(entry.full)
      const msgs = stat.size > 0 ? normalizeSessionMessages(JSON.parse(fs.readFileSync(entry.full, 'utf-8'))) : []
      sessions.push({
        id: entry.name.replace(/\.json$/, ''),
        updated_at: _formatTime(stat.mtimeMs),
        size: stat.size,
        turn_count: _turnCount(Array.isArray(msgs) ? msgs : []),
      })
    } catch (_e) {
      /* 跳过损坏的会话文件 */
    }
  }
  return sessions.slice(0, 20)
}

function _formatTime(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function getMemoryUsage(sessionId: string): MemoryUsage {
  const p = _sessionPath(sessionId)
  let used = 0
  if (fs.existsSync(p)) {
    try {
      used = fs.statSync(p).size
    } catch (_e) {
      used = 0
    }
  }
  const msgs = fs.existsSync(p) ? loadMessages(sessionId) : []
  return {
    used_bytes: used,
    capacity_bytes: _MAX_BYTES,
    percent: Math.round((used / _MAX_BYTES) * 100 * 10) / 10,
    turn_count: _turnCount(msgs),
  }
}

// 全局记忆用量：汇总所有会话文件，用于 session_id 为空或会话不存在时的兜底
// 保证 MemoryRing(SVG) 与 MemoryTab(div) 在无活跃会话时也显示一致、有意义的总量
function getGlobalMemoryUsage(): MemoryUsage {
  if (!fs.existsSync(_SESSIONS_DIR)) {
    return { used_bytes: 0, capacity_bytes: _MAX_BYTES, percent: 0, turn_count: 0 }
  }
  let totalUsed = 0
  let totalTurns = 0
  let sessionCount = 0
  try {
    const files = fs.readdirSync(_SESSIONS_DIR).filter((n) => n.endsWith('.json'))
    for (const name of files) {
      const full = path.join(_SESSIONS_DIR, name)
      try {
        const stat = fs.statSync(full)
        totalUsed += stat.size
        sessionCount++
        if (stat.size > 0) {
          const raw = fs.readFileSync(full, 'utf-8')
          const msgs = normalizeSessionMessages(JSON.parse(raw))
          totalTurns += _turnCount(msgs)
        }
      } catch (_e) {
        /* 跳过损坏的会话文件 */
      }
    }
  } catch (_e) {
    return { used_bytes: 0, capacity_bytes: _MAX_BYTES, percent: 0, turn_count: 0 }
  }
  // 容量随会话数线性增长，每个会话独享 1MB
  const capacity = Math.max(1, sessionCount) * _MAX_BYTES
  return {
    used_bytes: totalUsed,
    capacity_bytes: capacity,
    percent: Math.round((totalUsed / capacity) * 100 * 10) / 10,
    turn_count: totalTurns,
  }
}

function getCompressCandidates(
  sessionId: string,
  ratio = 0.4
): [ChatMessage[], number] {
  const msgs = loadMessages(sessionId)
  if (!msgs.length) return [[], 0]
  const count = Math.max(1, Math.floor(msgs.length * ratio))
  return [msgs.slice(0, count), count]
}

function applyCompression(sessionId: string, count: number, summaryText: string): void {
  const msgs = loadMessages(sessionId)
  if (count <= 0 || !msgs.length) return
  const summaryMsg: ChatMessage = { role: 'system', content: `[对话摘要] ${summaryText}` }
  const remaining = msgs.slice(count)
  saveMessages(sessionId, [summaryMsg, ...remaining])
}

function deleteSession(sessionId: string): void {
  const p = _sessionPath(sessionId)
  if (fs.existsSync(p)) {
    try {
      fs.unlinkSync(p)
    } catch (_e) {
      /* 忽略 */
    }
  }
}

function renameSession(sessionId: string, newName: string): void {
  const oldPath = _sessionPath(sessionId)
  if (!fs.existsSync(oldPath)) return
  const newPath = path.join(_SESSIONS_DIR, `${newName}.json`)
  try {
    fs.renameSync(oldPath, newPath)
  } catch (_e) {
    /* 忽略 */
  }
}

export {
  saveMessages,
  loadMessages,
  listSessions,
  getMemoryUsage,
  getGlobalMemoryUsage,
  sessionExists,
  getCompressCandidates,
  applyCompression,
  deleteSession,
  renameSession,
}
