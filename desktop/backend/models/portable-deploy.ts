// 免安装 llama.cpp 部署：检测本地 portable 目录、一键启动 llama-server 并暴露 OpenAI 兼容端点。
// 零新增依赖；只监听 127.0.0.1；路径与文件名严格白名单，绝不执行任意命令。
import fs from 'fs'
import os from 'os'
import path from 'path'
import { spawn } from 'child_process'

export const PORTABLE_API = 'http://127.0.0.1:8080/v1'

export interface PortableRuntimeStatus {
  installed: boolean
  root: string
  serverBinary: string | null
  models: string[]
  mmproj: string[]
  running: boolean
  activeModel: string | null
  managedPid: number | null
}

export interface PortableStartResult {
  ok: boolean
  endpoint: string
  model: string
  error?: string
}

function portableRoot(): string {
  if (process.env.MOE_PORTABLE_DIR && fs.existsSync(process.env.MOE_PORTABLE_DIR)) {
    return path.resolve(process.env.MOE_PORTABLE_DIR)
  }
  const candidates = [
    'E:\\moe-local',
    path.join(os.homedir(), '.moe', 'local'),
  ]
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, 'llamacpp', 'llama-server.exe'))) return path.resolve(c)
  }
  return path.resolve(candidates[0])
}

function safeName(name: string): boolean {
  return /^[A-Za-z0-9._-]+\.gguf$/i.test(name) && !name.includes('..')
}

function serverBinary(root: string): string | null {
  const p = path.join(root, 'llamacpp', 'llama-server.exe')
  return fs.existsSync(p) ? p : null
}

function listGguf(dir: string): string[] {
  try {
    return fs.readdirSync(dir)
      .filter((f) => safeName(f) && fs.statSync(path.join(dir, f)).isFile())
      .sort()
  } catch {
    return []
  }
}

function pidFile(): string {
  return path.join(os.homedir(), '.moe', 'portable-llama.pid')
}

function logFile(): string {
  return path.join(os.homedir(), '.moe', 'logs', 'llama-server.log')
}

function readManagedPid(): number | null {
  try {
    const pid = Number(fs.readFileSync(pidFile(), 'utf8').trim())
    return Number.isInteger(pid) && pid > 0 ? pid : null
  } catch {
    return null
  }
}

async function probeServer(): Promise<{ running: boolean; activeModel: string | null }> {
  try {
    const r = await fetch(`${PORTABLE_API}/models`, { signal: AbortSignal.timeout(1500) })
    if (!r.ok) return { running: false, activeModel: null }
    const data = await r.json() as { data?: Array<{ id?: string }> }
    const id = data.data?.[0]?.id
    return { running: true, activeModel: id ? path.basename(id) : null }
  } catch {
    return { running: false, activeModel: null }
  }
}

export async function getPortableRuntimeStatus(): Promise<PortableRuntimeStatus> {
  const root = portableRoot()
  const binary = serverBinary(root)
  const all = listGguf(path.join(root, 'models'))
  const models = all.filter((f) => !/^mmproj/i.test(f))
  const mmproj = all.filter((f) => /^mmproj/i.test(f))
  const live = await probeServer()
  return {
    installed: !!binary,
    root,
    serverBinary: binary,
    models,
    mmproj,
    running: live.running,
    activeModel: live.activeModel,
    managedPid: readManagedPid(),
  }
}

/** 启动免安装 llama-server；模型与 mmproj 仅允许 models 目录下的 .gguf 文件名 */
export async function startPortableServer(opts: {
  model?: string
  mmproj?: string
  context?: number
  reasoning?: 'on' | 'off'
} = {}): Promise<PortableStartResult> {
  const root = portableRoot()
  const binary = serverBinary(root)
  if (!binary) {
    return { ok: false, endpoint: PORTABLE_API, model: '', error: '未找到免安装 llama-server.exe' }
  }
  const modelsDir = path.join(root, 'models')
  const all = listGguf(modelsDir)
  const model = opts.model && all.includes(opts.model) && !/^mmproj/i.test(opts.model)
    ? opts.model
    : all.find((f) => !/^mmproj/i.test(f))
  if (!model || !safeName(model)) {
    return { ok: false, endpoint: PORTABLE_API, model: '', error: '未找到可用的 GGUF 模型' }
  }
  const proj = opts.mmproj && all.includes(opts.mmproj) && /^mmproj/i.test(opts.mmproj)
    ? opts.mmproj
    : all.find((f) => /^mmproj/i.test(f))
  const ctx = Math.min(65536, Math.max(2048, Math.round(Number(opts.context) || 16384)))
  const args = [
    '-m', path.join(modelsDir, model),
    ...(proj ? ['--mmproj', path.join(modelsDir, proj)] : []),
    '--host', '127.0.0.1',
    '--port', '8080',
    '-c', String(ctx),
    '-ngl', '99',
    '--parallel', '1',
    '--reasoning', opts.reasoning === 'on' ? 'on' : 'off',
  ]
  const live = await probeServer()
  if (live.running) {
    return { ok: true, endpoint: PORTABLE_API, model: live.activeModel || path.basename(model) }
  }
  fs.mkdirSync(path.dirname(logFile()), { recursive: true })
  const fd = fs.openSync(logFile(), 'a')
  try {
    const child = spawn(binary, args, {
      detached: true,
      windowsHide: true,
      stdio: ['ignore', fd, fd],
      cwd: path.dirname(binary),
    })
    child.unref()
    if (child.pid) fs.writeFileSync(pidFile(), String(child.pid), 'utf8')
  } finally {
    fs.closeSync(fd)
  }
  for (let i = 0; i < 120; i++) {
    await new Promise((r) => setTimeout(r, 1000))
    const check = await probeServer()
    if (check.running) return { ok: true, endpoint: PORTABLE_API, model: check.activeModel || path.basename(model) }
    if (readManagedPid() && fs.existsSync(logFile())) {
      const tail = fs.readFileSync(logFile(), 'utf8').slice(-500)
      if (/error|failed|out of memory/i.test(tail) && i > 10) {
        return { ok: false, endpoint: PORTABLE_API, model: path.basename(model), error: '加载失败，请查看 ~/.moe/logs/llama-server.log' }
      }
    }
  }
  return { ok: false, endpoint: PORTABLE_API, model: path.basename(model), error: '加载超时（120s），请查看 ~/.moe/logs/llama-server.log' }
}

export function stopPortableServer(): { ok: boolean; error?: string } {
  const pid = readManagedPid()
  if (!pid) return { ok: true }
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    } else {
      process.kill(pid, 'SIGTERM')
    }
    fs.rmSync(pidFile(), { force: true })
    return { ok: true }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}
