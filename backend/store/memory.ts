// 会话记忆存储：照搬 backend/store/memory.py
// 路径不变：~/.moe-agent/sessions/<sessionId>（T2.5：新会话为 <id>.jsonl append-only，旧 <id>.json 兼容）
import fs from 'fs'
import path from 'path'
import os from 'os'
import { readJson, writeJson, sanitizeSessionId } from './io'
import { sessionPath, legacySessionPath, resolveSessionPath, readSessionFile, readSessionMeta, saveSessionUsage, flushSessionWrites, SESSION_FORMAT_VERSION } from './session'
import type { SessionUsage } from '../models/usage'
import type { SessionUsageSummary } from '../types'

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
  usage?: SessionUsageSummary | null
  // P2-2 树形 fork：父会话 id（fork 生成的会话携带，UI 渲染分支树）
  parent_id?: string | null
}

interface MemoryUsage {
  used_bytes: number
  capacity_bytes: number
  percent: number
  turn_count: number
}

// 会话文件路径：优先 .jsonl（新），其次 .json（旧），新建 → .jsonl
function _sessionPath(sessionId: string, dir?: string): string {
  return resolveSessionPath(sessionId, dir)
}

// 格式感知归一化：Layer 9 结构化文件（{turns, activeTurn, summary}）→ 当前上下文消息
// 优先级：activeTurn.messages（崩溃现场）→ 最后一条已完成 turn → 旧版纯数组
export function normalizeSessionMessages(raw: unknown): ChatMessage[] {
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
  const p = _sessionPath(sessionId)
  return p.endsWith('.jsonl') ? fs.existsSync(p) || fs.existsSync(legacySessionPath(sessionId)) : fs.existsSync(p)
}

function _turnCount(messages: unknown[]): number {
  if (!Array.isArray(messages)) return 0
  return messages.filter((m) => m && (m as ChatMessage).role === 'user').length
}

function saveMessages(sessionId: string, messages: ChatMessage[], dir?: string): void {
  let msgs = [...messages]
  let raw = JSON.stringify(msgs)
  while (Buffer.byteLength(raw, 'utf-8') > _MAX_BYTES && msgs.length > 1) {
    msgs.shift()
    raw = JSON.stringify(msgs)
  }
  // T2.5 快照语义：新/现有 JSONL 文件 → 原子重写（meta + 单 turn 事件，保留 summary/usage）；
  // 旧 .json 文件保持旧读-改-写（向后兼容）
  const jsonlP = sessionPath(sessionId, dir)
  const jsonP = legacySessionPath(sessionId, dir)
  const useJsonl = !fs.existsSync(jsonP)
  if (useJsonl) {
    const prev = readSessionFile(sessionId, dir)
    const at = new Date().toISOString()
    const lines = [
      // 保留格式版本与 P2-2 父会话 id（快照重写不丢元数据）
      JSON.stringify({
        t: 'meta',
        id: sessionId,
        v: SESSION_FORMAT_VERSION,
        at,
        parentId: prev.parentId ?? undefined,
      }),
      JSON.stringify({ t: 'turn', n: 1, messages: msgs, toolResults: [], at }),
    ]
    if (prev.summary) lines.push(JSON.stringify({ t: 'summary', text: prev.summary.text, at: prev.summary.at }))
    if (prev.usage) lines.push(JSON.stringify({ t: 'usage', usage: prev.usage, at }))
    fs.mkdirSync(path.dirname(jsonlP), { recursive: true })
    const tmp = `${jsonlP}.tmp`
    fs.writeFileSync(tmp, lines.join('\n') + '\n', 'utf-8')
    fs.renameSync(tmp, jsonlP)
    return
  }
  // 旧 .json 原子写 + Layer 9 结构化保持
  const p = jsonP
  const existing = readJson<unknown>(p, null)
  if (existing && typeof existing === 'object' && !Array.isArray(existing)) {
    const e = existing as { id?: string; summary?: { text?: string; at?: string } | null; usage?: SessionUsage | null }
    writeJson(p, {
      id: e.id || sessionId,
      turns: [{ n: 1, messages: msgs, completedAt: new Date().toISOString() }],
      activeTurn: null,
      summary: e.summary ?? null,
      usage: e.usage ?? null,
    })
    return
  }
  writeJson(p, msgs)
}

function loadMessages(sessionId: string, dir?: string): ChatMessage[] {
  const p = resolveSessionPath(sessionId, dir)
  if (!fs.existsSync(p)) return []
  if (p.endsWith('.jsonl')) {
    return normalizeSessionMessages(readSessionFile(sessionId, dir))
  }
  return normalizeSessionMessages(readJson<unknown>(p, null))
}

/**
 * 会话列表分页：mtime 倒序，取 [offset, offset+limit) 段。
 * 默认一页 20 条；limit ≤ 0 时返回全部（兼容旧调用方）。
 * T2.5：支持 .jsonl（尾部懒加载元数据）与旧 .json（全量归一化）。
 */
function listSessions(limit = 20, offset = 0): SessionInfo[] {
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
    const isJsonl = entry.name.endsWith('.jsonl')
    if (!isJsonl && !entry.name.endsWith('.json')) continue
    const id = entry.name.replace(/\.(jsonl|json)$/, '')
    try {
      const stat = fs.statSync(entry.full)
      let usage: SessionUsage | null = null
      let turnCount = 0
      let parentId: string | null = null
      if (isJsonl) {
        // 尾部懒加载：大文件不全量读取（turnCount 可能为近似下限）
        const meta = readSessionMeta(id)
        if (!meta.exists) continue
        usage = meta.usage
        turnCount = meta.turnCount
        parentId = meta.parentId ?? null
      } else {
        const raw = stat.size > 0 ? JSON.parse(fs.readFileSync(entry.full, 'utf-8')) : null
        const msgs = raw ? normalizeSessionMessages(raw) : []
        turnCount = _turnCount(Array.isArray(msgs) ? msgs : [])
        usage = raw && typeof raw === 'object' && !Array.isArray(raw) ? ((raw as { usage?: SessionUsage }).usage ?? null) : null
      }
      sessions.push({
        id,
        updated_at: _formatTime(stat.mtimeMs),
        size: stat.size,
        turn_count: turnCount,
        usage: usage && usage.sessionId === id ? toUsageInfo(usage) : null,
        parent_id: parentId,
      })
    } catch (_e) {
      /* 跳过损坏的会话文件 */
    }
  }
  if (limit <= 0) return sessions
  return sessions.slice(offset, offset + limit)
}

function _formatTime(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

// 会话文件 usage → 列表展示字段（T1.2）
export function toUsageInfo(u: SessionUsage): SessionUsageSummary {
  return {
    model: u.model || '',
    requests: u.requests || 0,
    input_tokens: u.inputTokens || 0,
    output_tokens: u.outputTokens || 0,
    cache_read_tokens: u.cacheReadTokens || 0,
    cache_write_tokens: u.cacheWriteTokens || 0,
    total_tokens: (u.inputTokens || 0) + (u.outputTokens || 0) + (u.cacheReadTokens || 0) + (u.cacheWriteTokens || 0),
    cost_usd: u.costUsd || 0,
  }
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
    const files = fs.readdirSync(_SESSIONS_DIR).filter((n) => n.endsWith('.json') || n.endsWith('.jsonl'))
    for (const name of files) {
      const full = path.join(_SESSIONS_DIR, name)
      try {
        const stat = fs.statSync(full)
        totalUsed += stat.size
        sessionCount++
        if (stat.size > 0 && name.endsWith('.jsonl')) {
          totalTurns += readSessionMeta(name.replace(/\.jsonl$/, '')).turnCount
        } else if (stat.size > 0) {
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
  // P1-2 先冲刷：避免删除后 pending 事件重建幽灵文件（flush 时 appendFileSync 会重建路径）
  flushSessionWrites()
  for (const p of [legacySessionPath(sessionId), sessionPath(sessionId)]) {
    if (fs.existsSync(p)) {
      try {
        fs.unlinkSync(p)
      } catch (_e) {
        /* 忽略 */
      }
    }
  }
}

/**
 * 会话重命名：新名称过 sanitizeSessionId（防路径穿越/非法字符），
 * 目标名已存在或改名失败时返回 null；成功返回新会话 id（= 新文件名）。
 * T2.5：按实际格式（.jsonl/.json）同步改名，usage.sessionId 跟随。
 */
function renameSession(sessionId: string, newName: string): string | null {
  const safeName = sanitizeSessionId(newName)
  if (!safeName || safeName === 'unknown') return null
  const oldPath = _sessionPath(sessionId)
  if (!fs.existsSync(oldPath)) return null
  const currentId = sanitizeSessionId(sessionId)
  if (safeName === currentId) return currentId
  const ext = oldPath.endsWith('.jsonl') ? '.jsonl' : '.json'
  const newPath = path.join(_SESSIONS_DIR, `${safeName}${ext}`)
  if (fs.existsSync(newPath)) return null
  try {
    // P1-2 先冲刷待写缓冲：pending 事件必须落盘后再 rename（否则写回旧路径产生幽灵文件）
    flushSessionWrites()
    fs.renameSync(oldPath, newPath)
    // T1.2：文件改名后同步 usage.sessionId，恢复校验不因改名而清零（用量跟随会话）
    try {
      if (ext === '.jsonl') {
        // 改名已完成：以新 id 读取（resolvePath 按新文件名定位）
        const f = readSessionFile(safeName)
        if (f.usage) {
          f.usage = { ...f.usage, sessionId: safeName }
          saveSessionUsage(safeName, f.usage)
        }
      } else {
        const raw = readJson<unknown>(newPath, null)
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
          const f = raw as { usage?: SessionUsage | null }
          if (f.usage && typeof f.usage === 'object' && (f.usage as SessionUsage).sessionId === currentId) {
            f.usage = { ...(f.usage as SessionUsage), sessionId: safeName }
            writeJson(newPath, f)
          }
        }
      }
    } catch (_e) {
      /* 用量同步失败不影响改名本身 */
    }
    return safeName
  } catch (_e) {
    return null
  }
}

// P2-2 树形 fork：克隆父会话消息到新会话，meta 记录 parentId（父会话不变，分支独立演化）
// 返回新会话 id；父会话不存在/读取失败 → 返回 null
function forkSession(parentId: string): string | null {
  const parent = sanitizeSessionId(parentId)
  if (!sessionExists(parent)) return null
  flushSessionWrites()
  const msgs = loadMessages(parent)
  if (!Array.isArray(msgs) || !msgs.length) return null
  const newId = `fork-${parent}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
  const at = new Date().toISOString()
  const lines = [
    // 格式版本沿用当前版本，meta 携带父会话 id
    JSON.stringify({ t: 'meta', id: newId, v: SESSION_FORMAT_VERSION, at, parentId: parent }),
    JSON.stringify({ t: 'turn', n: 1, messages: msgs, toolResults: [], at }),
  ]
  const p = sessionPath(newId)
  fs.mkdirSync(path.dirname(p), { recursive: true })
  const tmp = `${p}.tmp`
  fs.writeFileSync(tmp, lines.join('\n') + '\n', 'utf-8')
  fs.renameSync(tmp, p)
  return newId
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
  forkSession,
}
