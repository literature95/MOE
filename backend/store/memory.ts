// 会话记忆存储：照搬 backend/store/memory.py
// 路径不变：~/.moe-agent/sessions/<sessionId>.json（数据兼容性）
import fs from 'fs'
import path from 'path'
import os from 'os'
import { readJson, writeJson } from './io'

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

function _sessionPath(sessionId: string): string {
  fs.mkdirSync(_SESSIONS_DIR, { recursive: true })
  return path.join(_SESSIONS_DIR, `${sessionId}.json`)
}

function _turnCount(messages: unknown[]): number {
  if (!Array.isArray(messages)) return 0
  return messages.filter((m) => m && (m as ChatMessage).role === 'user').length
}

function saveMessages(sessionId: string, messages: ChatMessage[]): void {
  const p = _sessionPath(sessionId)
  let msgs = [...messages]
  let raw = JSON.stringify(msgs)
  while (Buffer.byteLength(raw, 'utf-8') > _MAX_BYTES && msgs.length > 1) {
    msgs.shift()
    raw = JSON.stringify(msgs)
  }
  // 原子写：临时文件 + fs.renameSync，避免写一半崩溃导致会话文件损坏（记忆「消失」）
  writeJson(p, msgs)
}

function loadMessages(sessionId: string): ChatMessage[] {
  return readJson<ChatMessage[]>(_sessionPath(sessionId), [])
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
      const msgs = stat.size > 0 ? JSON.parse(fs.readFileSync(entry.full, 'utf-8')) : []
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
  getCompressCandidates,
  applyCompression,
  deleteSession,
  renameSession,
}
