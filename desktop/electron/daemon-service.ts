// 后台服务（daemon）生命周期管理：脱离 Electron 窗口常驻，桌面端退出后任务继续跑
// - 启动前读 ~/.moe-agent/server.json：pid 存活且构建标签一致 → 直接复用（等待管道可连）
// - 否则结束旧进程并 detached 启动新 daemon（日志写 ~/.moe-agent/logs/daemon.log）
// - 看门狗：应用运行期间 daemon 异常退出则 1s 后拉起
import fs from 'fs'
import os from 'os'
import net from 'net'
import path from 'path'
import { spawn, spawnSync, type ChildProcess } from 'child_process'
import {
  isPidAlive,
  readServiceState,
  removeServiceState,
  type ServiceState,
} from '../backend/service-state'

export interface EnsureDaemonOptions {
  daemonPath: string
  pipePath: string
  resourcesPath: string
  version: string
  log: (msg: string) => void
}

let child: ChildProcess | null = null
let watchdogTimer: ReturnType<typeof setTimeout> | null = null
let stopping = false
let lastOptions: EnsureDaemonOptions | null = null

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

/** 构建标签：版本 + daemon.js mtime（dev 重新编译 / 打包升级后自动替换旧后台服务） */
export function computeDaemonTag(daemonPath: string, version: string): string {
  let mtime = 0
  try {
    mtime = Math.floor(fs.statSync(daemonPath).mtimeMs)
  } catch (_e) {
    mtime = 0
  }
  return `${version}:${mtime}`
}

export function probePipe(pipePath: string, timeoutMs = 800): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false
    const sock = net.connect(pipePath)
    const finish = (ok: boolean): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      try {
        sock.destroy()
      } catch (_e) {
        /* 忽略 */
      }
      resolve(ok)
    }
    const timer = setTimeout(() => finish(false), timeoutMs)
    timer.unref?.()
    sock.once('connect', () => finish(true))
    sock.once('error', () => finish(false))
  })
}

/** 等待管道可连（daemon 启动需要一点时间） */
export async function waitForPipe(pipePath: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await probePipe(pipePath, 500)) return true
    await sleep(200)
  }
  return false
}

export function killPid(pid: number): void {
  if (!isPidAlive(pid)) return
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      })
    } else {
      process.kill(pid, 'SIGTERM')
    }
  } catch (_e) {
    /* 进程可能已退出 */
  }
}

function openDaemonLog(): number | 'ignore' {
  try {
    const dir = path.join(os.homedir(), '.moe-agent', 'logs')
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, 'daemon.log')
    try {
      if (fs.statSync(file).size > 5 * 1024 * 1024) {
        fs.renameSync(file, `${file}.1`)
      }
    } catch (_e) {
      /* 首次写日志 */
    }
    return fs.openSync(file, 'a')
  } catch (_e) {
    return 'ignore'
  }
}

function spawnDetachedDaemon(opts: EnsureDaemonOptions, tag: string): void {
  const logFd = openDaemonLog()
  const d = spawn(process.execPath, [opts.daemonPath, '--pipe', opts.pipePath, '--tag', tag], {
    env: {
      ...process.env,
      // ELECTRON_RUN_AS_NODE：让 electron 进程以纯 node 方式运行脚本（dev/打包均可）
      ELECTRON_RUN_AS_NODE: '1',
      MOE_RESOURCES_PATH: opts.resourcesPath,
    },
    stdio: ['ignore', logFd, logFd],
    // detached + unref：桌面端退出后 daemon 继续运行（后台服务）
    detached: true,
    windowsHide: true,
  })
  d.unref()
  child = d
  if (typeof logFd === 'number') {
    // 子进程已继承 fd，父进程可关闭自己的副本
    try {
      fs.closeSync(logFd)
    } catch (_e) {
      /* 忽略 */
    }
  }
  opts.log(`[daemon] spawned detached pid=${d.pid} tag=${tag}`)

  d.on('exit', (code, signal) => {
    opts.log(`[watchdog] daemon exited code=${code} signal=${signal}`)
    if (child === d) child = null
    if (stopping) return
    if (watchdogTimer) clearTimeout(watchdogTimer)
    watchdogTimer = setTimeout(() => {
      watchdogTimer = null
      if (!stopping && lastOptions) {
        void ensureDaemonService(lastOptions).catch((e) =>
          opts.log(`[watchdog] restart failed: ${String((e as Error).message || e)}`)
        )
      }
    }, 1000)
  })
  d.on('error', (e: Error) => {
    opts.log(`[watchdog] daemon spawn error: ${e.message}`)
    if (child === d) child = null
  })
}

/**
 * 确保后台 daemon 在运行：
 * - 已有同构建的常驻 daemon → 复用（'reused'）
 * - 否则结束旧 daemon 并启动新的（'started'）
 * - 本进程已持有子进程 → 'running'
 */
export async function ensureDaemonService(
  opts: EnsureDaemonOptions
): Promise<'reused' | 'started' | 'running'> {
  lastOptions = opts
  stopping = false
  if (child && child.exitCode === null && !child.killed) return 'running'

  const tag = computeDaemonTag(opts.daemonPath, opts.version)
  const state = readServiceState()
  if (state && state.mode === 'pipe' && state.pipe === opts.pipePath && isPidAlive(state.pid)) {
    if (state.tag === tag) {
      // 可能是刚开机/刚启动的 daemon，稍等管道就绪
      if (await waitForPipe(opts.pipePath, 2500)) {
        opts.log(`[daemon] reusing background service pid=${state.pid} tag=${tag}`)
        return 'reused'
      }
    }
    opts.log(
      `[daemon] replacing stale service pid=${state.pid} (tag ${state.tag || 'none'} → ${tag})`
    )
    killPid(state.pid)
    removeServiceState(state.pid)
    await sleep(300)
  }

  spawnDetachedDaemon(opts, tag)
  return 'started'
}

/** 应用退出：只停止看门狗，不杀后台 daemon（它已 detached 常驻） */
export function markServiceStopping(): void {
  stopping = true
  if (watchdogTimer) {
    clearTimeout(watchdogTimer)
    watchdogTimer = null
  }
}

/** 主动停止后台服务（更新安装前 / 用户显式停止时用）：结束 daemon 并清状态文件 */
export function stopDaemonService(): void {
  markServiceStopping()
  const state = readServiceState()
  if (state && isPidAlive(state.pid)) killPid(state.pid)
  if (state) removeServiceState(state.pid)
  if (child) {
    try {
      if (child.pid) killPid(child.pid)
    } catch (_e) {
      /* 忽略 */
    }
    child = null
  }
}

export interface BackgroundServiceStatus {
  running: boolean
  pid?: number
  mode?: string
  port?: number
  startedAt?: string
}

export function getBackgroundServiceStatus(): BackgroundServiceStatus {
  const state: ServiceState | null = readServiceState()
  if (!state) return { running: false }
  return {
    running: isPidAlive(state.pid),
    pid: state.pid,
    mode: state.mode,
    port: state.port,
    startedAt: state.startedAt,
  }
}
