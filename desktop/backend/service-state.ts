// 后台服务状态文件：~/.moe/server.json（pid / 传输方式 / 可选 token / 构建标签）
// daemon 启动时写入、退出时清理；Electron 主进程据此复用已常驻的 daemon（关掉桌面端任务仍继续跑）
import fs from 'fs'
import os from 'os'
import path from 'path'
import { randomUUID } from 'crypto'
import { readJson, writeJson } from './store/io'

export interface ServiceState {
  pid: number
  mode: 'pipe' | 'http'
  pipe?: string
  port?: number
  /** HTTP 监听地址（缺省 127.0.0.1；远程部署时可为 0.0.0.0） */
  host?: string
  /** HTTP 鉴权 token（可选；设置后除 /api/health 外请求必须携带 x-moe-token 或 Authorization: Bearer） */
  token?: string
  /** 构建标签（版本 + daemon.js mtime）：Electron 启动时不一致则替换旧 daemon */
  tag?: string
  startedAt: string
}

/**
 * 品牌更名后的数据目录迁移：~/.moe-agent → ~/.moe。
 * 新目录已存在时不动旧目录，避免覆盖用户数据；失败只告警，不阻断启动。
 */
export function migrateLegacyHome(): void {
  const home = os.homedir()
  const legacy = path.join(home, '.moe-agent')
  const current = path.join(home, '.moe')
  try {
    if (fs.existsSync(legacy) && !fs.existsSync(current)) {
      fs.renameSync(legacy, current)
      console.log('[migration] ~/.moe-agent → ~/.moe')
    }
  } catch (e) {
    console.warn('[migration] legacy home migration failed:', String(e))
  }
}

/** 状态文件路径（MOE_SERVICE_STATE_PATH 可覆盖，测试隔离） */
export function getServiceStatePath(): string {
  return process.env.MOE_SERVICE_STATE_PATH || path.join(os.homedir(), '.moe', 'server.json')
}

export function readServiceState(): ServiceState | null {
  const raw = readJson<ServiceState | null>(getServiceStatePath(), null)
  if (!raw || typeof raw !== 'object' || typeof raw.pid !== 'number') return null
  if (raw.mode !== 'pipe' && raw.mode !== 'http') return null
  return raw
}

export function writeServiceState(state: ServiceState): void {
  writeJson(getServiceStatePath(), state)
}

/** 仅当记录中的 pid 匹配时才删除，避免旧 daemon 退出时误删新 daemon 的状态 */
export function removeServiceState(pid: number): void {
  try {
    const cur = readServiceState()
    if (!cur || cur.pid === pid) fs.unlinkSync(getServiceStatePath())
  } catch (_e) {
    /* 忽略 */
  }
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

export function generateServiceToken(): string {
  return `moe-${randomUUID().replace(/-/g, '')}`
}
