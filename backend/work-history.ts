// 工作模式历史版本存储：~/.moe-agent/work-history/<pathHash>.json
// 每个文件保留最近 20 版快照（AI 覆盖前 / 手动保存前 / 恢复前），不污染项目工作区
import fs from 'fs'
import os from 'os'
import path from 'path'
import crypto from 'crypto'

export type WorkSnapshotReason = 'ai' | 'manual' | 'restore'

export interface WorkHistoryVersion {
  id: string
  time: string
  size: number
  reason: WorkSnapshotReason
  content: string
}

export interface WorkHistoryMeta {
  id: string
  time: string
  size: number
  reason: WorkSnapshotReason
}

interface HistoryFile {
  path: string
  versions: WorkHistoryVersion[]
}

export const WORK_HISTORY_LIMIT = 20
const MAX_SNAPSHOT_BYTES = 1024 * 1024

let _historyDir = path.join(os.homedir(), '.moe-agent', 'work-history')

/** 测试重定向历史目录（传 null 恢复默认） */
export function setWorkHistoryDir(dir: string | null): void {
  _historyDir = dir || path.join(os.homedir(), '.moe-agent', 'work-history')
}

export function getWorkHistoryDir(): string {
  return _historyDir
}

/** 解析工作区内文件绝对路径；越界返回 null */
export function resolveWorkspaceFile(wsPath: string, filePath: string): string | null {
  if (!wsPath || !filePath) return null
  const base = path.resolve(wsPath)
  const full = path.resolve(base, filePath)
  if (full !== base && !full.startsWith(base + path.sep)) return null
  return full
}

/** 规范化路径用于哈希/比较（Windows 大小写不敏感） */
export function normalizeWorkPath(absPath: string): string {
  const resolved = path.resolve(absPath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function historyFileOf(absPath: string): string {
  const key = normalizeWorkPath(absPath)
  const hash = crypto.createHash('sha1').update(key).digest('hex')
  return path.join(_historyDir, `${hash}.json`)
}

function readHistory(absPath: string): HistoryFile {
  try {
    const raw = fs.readFileSync(historyFileOf(absPath), 'utf-8')
    const parsed = JSON.parse(raw) as HistoryFile
    if (parsed && Array.isArray(parsed.versions)) return parsed
  } catch (_e) {
    /* 不存在或损坏视为空 */
  }
  return { path: path.resolve(absPath), versions: [] }
}

function writeHistory(absPath: string, data: HistoryFile): void {
  fs.mkdirSync(_historyDir, { recursive: true })
  fs.writeFileSync(historyFileOf(absPath), JSON.stringify(data), 'utf-8')
}

/**
 * 记录一条快照（旧内容）。内容为空/与最新一条相同/超过 1MB 时跳过。
 * 只保留最近 WORK_HISTORY_LIMIT 版（丢弃最旧）。
 */
export function recordWorkSnapshot(
  absPath: string,
  content: string,
  reason: WorkSnapshotReason
): WorkHistoryVersion | null {
  if (typeof content !== 'string') return null
  if (Buffer.byteLength(content, 'utf-8') > MAX_SNAPSHOT_BYTES) return null
  const data = readHistory(absPath)
  const latest = data.versions[data.versions.length - 1]
  if (latest && latest.content === content) return null
  const version: WorkHistoryVersion = {
    id: `v${Date.now()}-${crypto.randomUUID().slice(0, 8)}`,
    time: new Date().toISOString(),
    size: Buffer.byteLength(content, 'utf-8'),
    reason,
    content,
  }
  data.path = path.resolve(absPath)
  data.versions.push(version)
  if (data.versions.length > WORK_HISTORY_LIMIT) {
    data.versions = data.versions.slice(data.versions.length - WORK_HISTORY_LIMIT)
  }
  writeHistory(absPath, data)
  return version
}

/** 读取磁盘现有文本并快照；不存在/二进制/过大时跳过，返回是否记录 */
export function snapshotWorkFile(absPath: string, reason: WorkSnapshotReason): boolean {
  try {
    if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) return false
    const stat = fs.statSync(absPath)
    if (stat.size > MAX_SNAPSHOT_BYTES) return false
    const raw = fs.readFileSync(absPath)
    if (raw.subarray(0, 8192).includes(0)) return false
    return recordWorkSnapshot(absPath, raw.toString('utf-8'), reason) !== null
  } catch (_e) {
    return false
  }
}

/** 历史列表（新 → 旧，不含正文） */
export function listWorkHistory(absPath: string): WorkHistoryMeta[] {
  const data = readHistory(absPath)
  return [...data.versions].reverse().map((v) => ({
    id: v.id,
    time: v.time,
    size: v.size,
    reason: v.reason,
  }))
}

/** 读取单条历史版本 */
export function getWorkHistoryItem(
  absPath: string,
  id: string
): { content: string; version: WorkHistoryMeta } | null {
  const data = readHistory(absPath)
  const found = data.versions.find((v) => v.id === id)
  if (!found) return null
  return {
    content: found.content,
    version: { id: found.id, time: found.time, size: found.size, reason: found.reason },
  }
}

/**
 * 恢复历史版本：先快照当前磁盘内容（reason=restore），再写入旧版本。
 * 失败返回 { ok:false, error }。
 */
export function restoreWorkVersion(
  absPath: string,
  id: string
): { ok: boolean; content?: string; error?: string } {
  const data = readHistory(absPath)
  const found = data.versions.find((v) => v.id === id)
  if (!found) return { ok: false, error: 'version not found' }
  snapshotWorkFile(absPath, 'restore')
  try {
    fs.mkdirSync(path.dirname(absPath), { recursive: true })
    fs.writeFileSync(absPath, found.content, 'utf-8')
    return { ok: true, content: found.content }
  } catch (e) {
    return { ok: false, error: String((e as Error).message || e) }
  }
}
