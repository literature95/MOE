// Layer 9 turn 级持久化（见 TURN-BASED-LOOP.md §14）：独立于 memoryMode 的 save point（崩溃恢复）
// T2.5 JSONL 会话存储：新会话写入 append-only JSONL（<id>.jsonl）——每次事件一行，崩溃不损坏；
// 旧版 <id>.json 快照格式仍可读（向后兼容，已有会话不迁移）。
// JSONL 事件行：{"t":"meta"|"active"|"turn"|"summary"|"usage"|"compress", ...}；读取重放还原 SessionFile。
// P2-4 compress 帧：文件超过阈值时把旧 turn 事件 gzip 压缩为单行 base64 帧（重放解压展开），
// 大会话不再全文明文驻留磁盘；meta/active/summary/usage/permission 保持明文（尾部读取不依赖解压）。
import fs from 'fs'
import path from 'path'
import os from 'os'
import zlib from 'zlib'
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
  // P1-4 会话格式版本号：重放 meta 事件得出（旧 JSONL 无 v 字段 → 1）
  formatVersion?: number | null
  // P2-2 树形 fork：父会话 id（fork 生成的会话携带，UI 渲染分支树）
  parentId?: string | null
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
  formatVersion?: number | null
  // P2-2 树形 fork：父会话 id（仅 fork 生成的会话有值）
  parentId?: string | null
}

// 尾部懒加载块大小：列表/搜索场景只读文件头部 + 尾部这一段（大文件不全量读取）
const TAIL_BYTES = 512 * 1024

// P1-4 会话格式版本号：meta 事件携带 v 字段。
// 版本 1 = 旧 JSONL（meta 无 v 字段）；版本 2 = 当前。读取侧向后兼容（无 v → 1）。
// 约定：仅新增事件字段保持同版本（重放向后兼容），破坏性结构变更才 +1。
export const SESSION_FORMAT_VERSION = 2
export const LEGACY_SESSION_FORMAT_VERSION = 1

// P1-2 批量异步写盘：turn/summary/usage/permission 事件先入队，定时攒批 flush
// （减少频繁小文件写的 I/O 放大）；active 事件同步写（崩溃恢复基座必须可靠）。
// 读取侧入口强制 flushSessionWrites 保证读写一致性；
// 崩溃窗口：进程被杀最多丢 WRITE_FLUSH_DELAY_MS 内未 flush 的普通事件
// （恢复靠 activeTurn，不受影响）。进程退出钩子兜底 flush。
const WRITE_FLUSH_DELAY_MS = 100
const WRITE_FLUSH_BATCH_CHARS = 256 * 1024
interface PendingWrite {
  path: string
  line: string
}
let pendingWrites: PendingWrite[] = []
let flushTimer: NodeJS.Timeout | null = null
let pendingBytes = 0

// P2-4 会话文件压缩帧：文件超过阈值时把一半旧 turn 事件 gzip 压缩为单行帧（原子重写）。
// threshold 可选（测试注入小阈值强制触发）；重放时展开（expandCompressedFrames）。
// meta/active/summary/usage/permission 保持明文（readSessionMeta 尾块统计不依赖解压）。
export function compactSessionFile(p: string, threshold: number = COMPRESS_THRESHOLD_BYTES): boolean {
  try {
    if (!fs.existsSync(p) || fs.statSync(p).size <= threshold) return false
    const text = fs.readFileSync(p, 'utf-8')
    const lines = text.split('\n').filter((l) => l.trim())
    if (lines.length < 3) return false
    const parsed: Array<SessionEvent | null> = lines.map((l) => {
      try {
        return JSON.parse(l) as SessionEvent
      } catch {
        return null
      }
    })
    // 收集所有 turn 行索引（保序）；至少 2 个 turn 才值得压缩
    const turnIdx: number[] = []
    for (let i = 0; i < parsed.length; i++) {
      if (parsed[i] && parsed[i]!.t === 'turn') turnIdx.push(i)
    }
    if (turnIdx.length < 2) return false
    const compressCount = Math.floor(turnIdx.length / 2)
    const toCompress = new Set(turnIdx.slice(0, compressCount))
    const frames = parsed
      .filter((_, i) => toCompress.has(i))
      .map((ev) => ev as SessionEvent)
    const gz = zlib.gzipSync(Buffer.from(JSON.stringify(frames), 'utf-8'))
    const at = new Date().toISOString()
    // 帧放原首个 turn 的位置（meta 之后）：保证重放时间序（帧内事件均早于其后明文事件）
    const newLines = [
      JSON.stringify({ t: 'compress', frames: gz.toString('base64'), at }),
      ...lines.filter((_, i) => !toCompress.has(i)),
    ]
    const tmp = `${p}.tmp`
    fs.writeFileSync(tmp, newLines.join('\n') + '\n', 'utf-8')
    fs.renameSync(tmp, p)
    return true
  } catch (e) {
    console.error('[session] 压缩帧写盘失败（跳过）:', (e as Error).message)
    return false
  }
}

export function flushSessionWrites(): void {
  if (!pendingWrites.length) return
  const batch = pendingWrites
  pendingWrites = []
  pendingBytes = 0
  if (flushTimer) {
    clearTimeout(flushTimer)
    flushTimer = null
  }
  // 按文件分组，一次 appendFileSync 写一个文件的所有行
  const byPath = new Map<string, string[]>()
  for (const w of batch) {
    const arr = byPath.get(w.path) || []
    arr.push(w.line)
    byPath.set(w.path, arr)
  }
  for (const [p, lines] of byPath) {
    try {
      // 文件不存在（已被删除/改名）→ 跳过，不重建幽灵文件
      // （appendEvent 入队时文件必已存在——meta 首行同步写保证）
      if (!fs.existsSync(p)) continue
      fs.mkdirSync(path.dirname(p), { recursive: true })
      fs.appendFileSync(p, lines.join(''), 'utf-8')
      // P2-4 超阈值 → 压缩旧 turn 帧（减少明文驻盘；原子重写不影响 append 语义）
      if (fs.statSync(p).size > COMPRESS_THRESHOLD_BYTES) compactSessionFile(p)
    } catch (e) {
      console.error('[session] flush failed:', p, (e as Error).message)
    }
  }
}

process.on('exit', flushSessionWrites)

function scheduleFlush(): void {
  if (flushTimer) return
  flushTimer = setTimeout(() => {
    flushTimer = null
    flushSessionWrites()
  }, WRITE_FLUSH_DELAY_MS)
}

type SessionEvent =
  | { t: 'meta'; id: string; v?: number; at: string; parentId?: string }
  | { t: 'active'; n: number; messages: TurnMessage[]; at: string }
  | { t: 'turn'; n: number; messages: TurnMessage[]; toolResults: unknown[]; at: string }
  | { t: 'summary'; text: string; at: string }
  | { t: 'usage'; usage: SessionUsage; at: string }
  | { t: 'permission'; mode: string; at: string }
  // P2-4 压缩帧：frames = gzip(JSON 数组) 的 base64（仅含 turn 事件，按时间序）
  | { t: 'compress'; frames: string; at: string }

// P2-4 压缩帧阈值：单文件超过该字节数 → flush 时把一半旧 turn 事件压缩为帧
const COMPRESS_THRESHOLD_BYTES = 512 * 1024

// P2-4 重放时展开 compress 帧（gzip 解压 + JSON 解析）；损坏 → 空数组（读取侧防御）
function expandCompressedFrames(frames: string): SessionEvent[] {
  try {
    const raw = zlib.gunzipSync(Buffer.from(frames, 'base64'))
    const arr = JSON.parse(raw.toString('utf-8'))
    return Array.isArray(arr) ? (arr as SessionEvent[]) : []
  } catch (e) {
    console.error('[session] compress 帧解压失败（跳过该帧）:', (e as Error).message)
    return []
  }
}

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
  if (!fs.existsSync(p) || fs.statSync(p).size === 0) {
    // 首行 meta（P1-4 含格式版本号）：同步写，保证文件立即存在
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.appendFileSync(
      p,
      JSON.stringify({ t: 'meta', id: sessionId, v: SESSION_FORMAT_VERSION, at: new Date().toISOString() }) + '\n',
      'utf-8'
    )
  }
  const line = JSON.stringify(ev) + '\n'
  if (ev.t === 'active') {
    // 恢复关键事件同步写（P1-3 副作用前 checkpoint 依赖其可靠性）；先冲刷待写缓冲保持顺序
    flushSessionWrites()
    fs.appendFileSync(p, line, 'utf-8')
    return
  }
  // P1-2 批量异步写盘：入队攒批
  pendingWrites.push({ path: p, line })
  pendingBytes += line.length
  if (pendingBytes >= WRITE_FLUSH_BATCH_CHARS) flushSessionWrites()
  else scheduleFlush()
}

// ===== JSONL 重放 =====

// 单事件应用（meta/active/turn/summary/usage/permission；压缩帧展开后复用同一逻辑）
function applyEvent(f: SessionFile, ev: SessionEvent, meta: { formatVersion: number | null; parentId: string | null }): void {
  if (ev.t === 'meta') {
    // P1-4 格式版本：meta 携带 v 字段；旧 JSONL 无 v → 1
    meta.formatVersion = typeof ev.v === 'number' ? ev.v : LEGACY_SESSION_FORMAT_VERSION
    // P2-2 树形 fork：meta 携带父会话 id
    meta.parentId = ev.parentId || null
  } else if (ev.t === 'active') {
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
  } else if (ev.t === 'compress') {
    // P2-4 展开压缩帧：内部事件按原时间序应用（帧位于文件头部，先于后续明文事件）
    for (const inner of expandCompressedFrames(ev.frames)) applyEvent(f, inner, meta)
  }
}

function replayJsonl(text: string, id: string): SessionFile {
  const f = emptySession(id)
  const meta = { formatVersion: null as number | null, parentId: null as string | null }
  for (const line of text.split('\n')) {
    const t = line.trim()
    if (!t) continue
    let ev: SessionEvent
    try {
      ev = JSON.parse(t) as SessionEvent
    } catch {
      continue // 忽略损坏行（追加写入不会出现，但防御）
    }
    applyEvent(f, ev, meta)
  }
  f.formatVersion = meta.formatVersion ?? LEGACY_SESSION_FORMAT_VERSION
  f.parentId = meta.parentId
  return f
}

// ===== 读取 =====

// 读取会话文件（全量重放）；旧版 .json 快照/纯数组格式归一化兼容
// P1-2 读取前强制冲刷待写缓冲（读写一致性，测试/即时读场景不丢事件）
export function readSessionFile(sessionId: string, dir?: string): SessionFile {
  flushSessionWrites()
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
    formatVersion: null, // 旧快照格式不属于 JSONL 版本体系
  }
}

// T2.5 懒加载元数据：只读文件头部 + 尾部块（列表/搜索场景不全量读取大文件）
export function readSessionMeta(sessionId: string, dir?: string): SessionMeta {
  flushSessionWrites()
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
        formatVersion: null,
        parentId: f.parentId ?? null,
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
    // P1-4 格式版本：meta 行在文件头（v 字段；旧 JSONL 无 v → 1）
    // P2-2 树形 fork：meta 行同时携带 parentId
    let formatVersion: number | null = null
    let parentId: string | null = null
    try {
      const metaLine = head.split('\n')[0]
      const meta = metaLine ? (JSON.parse(metaLine) as { t?: string; v?: number; parentId?: string }) : null
      if (meta && meta.t === 'meta') {
        formatVersion = typeof meta.v === 'number' ? meta.v : LEGACY_SESSION_FORMAT_VERSION
        parentId = meta.parentId || null
      }
    } catch {
      formatVersion = null
    }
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
      formatVersion,
      parentId,
    }
  } catch {
    return { exists: false, size: 0, turnCount: 0, turnCountApprox: false, lastMessage: null, summary: null, usage: null, permissionMode: null, formatVersion: null, parentId: null }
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
