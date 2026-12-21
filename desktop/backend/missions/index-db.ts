// 任务索引 SQLite 镜像（P2-8）：node:sqlite 可用时把任务与事件同步进 <missionsDir>/missions.sqlite，
// 用于统计/检索/重建；JSON 文件仍是唯一真相源，索引可随时由 rebuild 重建。
// Electron 内置 Node 20 没有 node:sqlite，或设置 MOE_MISSIONS_SQLITE=0 时自动降级为无操作。
import fs from 'fs'
import os from 'os'
import path from 'path'
import type { Mission, MissionEvent } from './types'

interface Stmt {
  run: (...args: unknown[]) => unknown
  get: (...args: unknown[]) => unknown
  all: (...args: unknown[]) => unknown[]
}
interface Db {
  exec: (sql: string) => void
  prepare: (sql: string) => Stmt
  close: () => void
}

let sqliteModule: { DatabaseSync: new (file: string) => Db } | null | undefined
let cached: { dir: string; db: Db } | null = null

function missionsDir(): string {
  return process.env.MOE_MISSIONS_DIR || path.join(os.homedir(), '.moe-agent', 'missions')
}

function loadSqlite(): { DatabaseSync: new (file: string) => Db } | null {
  if (sqliteModule !== undefined) return sqliteModule
  if (process.env.MOE_MISSIONS_SQLITE === '0') {
    sqliteModule = null
    return null
  }
  try {
    // 用运行时 require 避免在缺少 node:sqlite 的 Node 版本上静态加载失败
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('node:sqlite') as { DatabaseSync: new (file: string) => Db }
    sqliteModule = mod && typeof mod.DatabaseSync === 'function' ? mod : null
  } catch (_e) {
    sqliteModule = null
  }
  return sqliteModule
}

export function isMissionIndexAvailable(): boolean {
  return loadSqlite() !== null
}

function openDb(): Db | null {
  const mod = loadSqlite()
  if (!mod) return null
  const dir = missionsDir()
  if (cached && cached.dir === dir) return cached.db
  if (cached) {
    try {
      cached.db.close()
    } catch (_e) {
      /* 忽略 */
    }
    cached = null
  }
  try {
    fs.mkdirSync(dir, { recursive: true })
    const db = new mod.DatabaseSync(path.join(dir, 'missions.sqlite'))
    db.exec(`
      CREATE TABLE IF NOT EXISTS missions (
        id TEXT PRIMARY KEY,
        parent_id TEXT,
        title TEXT,
        status TEXT,
        objective TEXT,
        turns_used INTEGER,
        created_at TEXT,
        updated_at TEXT,
        done_at TEXT,
        data TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_missions_status ON missions(status);
      CREATE INDEX IF NOT EXISTS idx_missions_parent ON missions(parent_id);
      CREATE TABLE IF NOT EXISTS mission_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        mission_id TEXT NOT NULL,
        at TEXT,
        type TEXT,
        data TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_events_mission ON mission_events(mission_id);
    `)
    cached = { dir, db }
    return db
  } catch (_e) {
    return null
  }
}

/** 写入/更新一条任务索引（失败静默，不影响主流程） */
export function indexMission(m: Mission): void {
  try {
    const db = openDb()
    if (!db) return
    db.prepare(
      `INSERT INTO missions (id, parent_id, title, status, objective, turns_used, created_at, updated_at, done_at, data)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         parent_id=excluded.parent_id, title=excluded.title, status=excluded.status,
         objective=excluded.objective, turns_used=excluded.turns_used,
         created_at=excluded.created_at, updated_at=excluded.updated_at,
         done_at=excluded.done_at, data=excluded.data`
    ).run(
      m.id,
      m.parentId || null,
      m.title || '',
      m.status,
      m.objective || '',
      m.turnsUsed || 0,
      m.createdAt || '',
      m.updatedAt || '',
      m.doneAt || null,
      JSON.stringify(m)
    )
  } catch (_e) {
    /* 索引失败不影响主流程 */
  }
}

export function removeMissionIndex(id: string): void {
  try {
    const db = openDb()
    if (!db) return
    db.prepare('DELETE FROM missions WHERE id = ?').run(id)
    db.prepare('DELETE FROM mission_events WHERE mission_id = ?').run(id)
  } catch (_e) {
    /* 忽略 */
  }
}

export function indexEvent(missionId: string, event: MissionEvent): void {
  try {
    const db = openDb()
    if (!db) return
    db.prepare('INSERT INTO mission_events (mission_id, at, type, data) VALUES (?, ?, ?, ?)').run(
      missionId,
      String(event.at || new Date().toISOString()),
      String(event.type || ''),
      JSON.stringify(event)
    )
  } catch (_e) {
    /* 忽略 */
  }
}

/** 清空索引表（重建前调用） */
export function clearMissionIndex(): void {
  try {
    const db = openDb()
    if (!db) return
    db.exec('DELETE FROM missions; DELETE FROM mission_events;')
  } catch (_e) {
    /* 忽略 */
  }
}

export interface MissionIndexStats {
  available: boolean
  total: number
  events: number
  byStatus: Record<string, number>
}

/** 从索引读取统计（不可用时返回 available=false） */
export function queryMissionIndexStats(): MissionIndexStats {
  const db = openDb()
  if (!db) return { available: false, total: 0, events: 0, byStatus: {} }
  try {
    const byStatus: Record<string, number> = {}
    const rows = db.prepare('SELECT status, COUNT(*) AS n FROM missions GROUP BY status').all() as Array<{
      status?: unknown
      n?: unknown
    }>
    let total = 0
    for (const r of rows) {
      const n = Number(r.n) || 0
      byStatus[String(r.status || '')] = n
      total += n
    }
    const ev = db.prepare('SELECT COUNT(*) AS n FROM mission_events').get() as { n?: unknown } | undefined
    return { available: true, total, events: Number(ev?.n) || 0, byStatus }
  } catch (_e) {
    return { available: false, total: 0, events: 0, byStatus: {} }
  }
}

/** 读取索引中的任务行（供检索/校验用） */
export function listIndexedMissionIds(): string[] {
  const db = openDb()
  if (!db) return []
  try {
    const rows = db.prepare('SELECT id FROM missions ORDER BY updated_at DESC').all() as Array<{ id?: unknown }>
    return rows.map((r) => String(r.id || '')).filter(Boolean)
  } catch (_e) {
    return []
  }
}

/** 关闭缓存连接（测试隔离/切换目录时用） */
export function closeMissionIndex(): void {
  if (cached) {
    try {
      cached.db.close()
    } catch (_e) {
      /* 忽略 */
    }
    cached = null
  }
}

/** 重置模块级 sqlite 探测缓存（测试切换 MOE_MISSIONS_SQLITE 时用） */
export function resetMissionIndexModuleCache(): void {
  closeMissionIndex()
  sqliteModule = undefined
}
