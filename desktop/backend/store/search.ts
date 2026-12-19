// T1.5 会话历史全文搜索：零依赖（降级自 Pi FTS5 方案）
// 懒加载内存索引：每个会话文件首搜时构建 {mtime, text} 缓存，之后按 mtime 校验复用；
// 中文无空格分词，采用子串匹配（大小写不敏感），返回命中片段（snippet）。
// T2.5：支持 .jsonl（append-only 事件重放）与旧 .json 快照双格式。
import fs from 'fs'
import path from 'path'
import os from 'os'
import type { ChatMessage } from './memory'

// T2.5 JSONL 会话（宽松视图：搜索场景只需消息内容，不校验 TurnMessage 完整结构）
interface SessionFileView {
  turns: Array<{ messages?: ChatMessage[] }>
  activeTurn: { messages?: ChatMessage[] } | null
}

const _SESSIONS_DIR = path.join(os.homedir(), '.moe-agent', 'sessions')

export interface SearchHit {
  sessionId: string
  snippet: string
  updatedAt: string
  turnCount: number
  matchCount: number
}

interface IndexEntry {
  mtimeMs: number
  text: string
  turnCount: number
}

// 懒加载索引缓存：sessionId → {mtime, text, turnCount}（text = 全部消息 content 拼接 + 会话 id）
const _indexCache = new Map<string, IndexEntry>()

const SNIPPET_BEFORE = 40
const SNIPPET_AFTER = 100

// 收集会话内全部消息：结构化文件（Layer 9）合并所有 turns + activeTurn 现场；
// 旧版纯数组直接返回。全文搜索必须覆盖历史 turn，不能只取最后一条。
function collectAllMessages(raw: unknown): ChatMessage[] {
  if (Array.isArray(raw)) return raw
  if (raw && typeof raw === 'object') {
    const s = raw as SessionFileView
    const out: ChatMessage[] = []
    if (Array.isArray(s.turns)) {
      for (const t of s.turns) {
        if (Array.isArray(t.messages)) out.push(...t.messages)
      }
    }
    if (Array.isArray(s.activeTurn?.messages)) out.push(...s.activeTurn.messages)
    return out
  }
  return []
}

// T2.5 JSONL 会话重放为 SessionFileView（搜索索引全量构建）
function replayJsonlForSearch(text: string): SessionFileView {
  const f: SessionFileView = { turns: [], activeTurn: null }
  for (const line of text.split('\n')) {
    const t = line.trim()
    if (!t) continue
    let ev: { t?: string; messages?: ChatMessage[] }
    try {
      ev = JSON.parse(t)
    } catch {
      continue
    }
    if (ev.t === 'active' && Array.isArray(ev.messages) && ev.messages.length) {
      f.activeTurn = { messages: ev.messages }
    } else if (ev.t === 'turn') {
      f.turns.push({ messages: ev.messages || [] })
      f.activeTurn = null
    }
  }
  return f
}

// 构建单个会话的可搜索文本；返回 null 表示损坏/不可读（跳过）
function buildSessionText(sessionId: string, filePath: string): { text: string; turnCount: number } | null {
  try {
    const stat = fs.statSync(filePath)
    if (stat.size === 0) return null
    const content = fs.readFileSync(filePath, 'utf-8')
    const raw = filePath.endsWith('.jsonl') ? replayJsonlForSearch(content) : JSON.parse(content)
    const msgs = collectAllMessages(raw)
    const parts = msgs.map((m) => {
      const c = m.content || ''
      // tool_calls 参数也参与搜索（工具名 + 参数文本）
      const calls = Array.isArray(m.tool_calls)
        ? (m.tool_calls as Array<{ name?: string; function?: { name?: string; arguments?: string } }>).map((c) => {
            const name = c.function?.name || c.name || ''
            const args = c.function?.arguments || ''
            return `${name} ${args}`
          })
        : []
      return [c, ...calls].join('\n')
    })
    parts.push(sessionId)
    return { text: parts.join('\n'), turnCount: msgs.filter((m) => m.role === 'user').length }
  } catch {
    return null
  }
}

// 懒加载索引（mtime 校验），损坏文件返回 null
function ensureIndexed(sessionId: string, filePath: string): IndexEntry | null {
  let stat: fs.Stats
  try {
    stat = fs.statSync(filePath)
  } catch {
    return null
  }
  const cached = _indexCache.get(sessionId)
  if (cached && cached.mtimeMs === stat.mtimeMs) return cached
  const built = buildSessionText(sessionId, filePath)
  if (built === null) return null
  const entry = { mtimeMs: stat.mtimeMs, text: built.text, turnCount: built.turnCount }
  _indexCache.set(sessionId, entry)
  return entry
}

// 生成片段：以首个命中为中心截取上下文窗口
function makeSnippet(text: string, queryLower: string): string {
  const idx = text.toLowerCase().indexOf(queryLower)
  const qLen = queryLower.length
  const start = Math.max(0, idx - SNIPPET_BEFORE)
  const end = Math.min(text.length, idx + qLen + SNIPPET_AFTER)
  const pre = start > 0 ? '…' : ''
  const post = end < text.length ? '…' : ''
  return pre + text.slice(start, end).replace(/\n+/g, ' ⏎ ') + post
}

function countMatches(text: string, queryLower: string): number {
  let count = 0
  let from = 0
  for (;;) {
    const i = text.toLowerCase().indexOf(queryLower, from)
    if (i < 0) break
    count++
    from = i + queryLower.length
  }
  return count
}

/**
 * 全文搜索：遍历会话目录，懒加载索引 + 子串匹配。
 * query 为空/单字符返回空结果（避免噪声）；limit≤0 返回全部命中。
 * dir 可注入（测试用临时目录），默认 ~/.moe-agent/sessions。
 */
export function searchSessions(query: string, limit = 20, dir?: string): SearchHit[] {
  const q = (query || '').trim()
  if (q.length < 2) return []
  const sessionsDir = dir || _SESSIONS_DIR
  if (!fs.existsSync(sessionsDir)) return []
  const qLower = q.toLowerCase()
  const hits: SearchHit[] = []
  let entries: { name: string; full: string; mtime: number }[]
  try {
    entries = fs.readdirSync(sessionsDir).map((name) => {
      const full = path.join(sessionsDir, name)
      const stat = fs.statSync(full)
      return { name, full, mtime: stat.mtimeMs }
    })
  } catch {
    return []
  }
  entries.sort((a, b) => b.mtime - a.mtime)
  for (const entry of entries) {
    const isJsonl = entry.name.endsWith('.jsonl')
    if (!isJsonl && !entry.name.endsWith('.json')) continue
    const sessionId = entry.name.replace(/\.(jsonl|json)$/, '')
    const indexed = ensureIndexed(sessionId, entry.full)
    if (!indexed) continue
    const count = countMatches(indexed.text, qLower)
    if (count > 0) {
      hits.push({
        sessionId,
        snippet: makeSnippet(indexed.text, qLower),
        updatedAt: _formatTime(entry.mtime),
        turnCount: indexed.turnCount,
        matchCount: count,
      })
      if (limit > 0 && hits.length >= limit) break
    }
  }
  return hits
}

function _formatTime(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

// 测试辅助：清空索引缓存（会话文件变更/删除后重建）
export function clearSearchIndex(): void {
  _indexCache.clear()
}
