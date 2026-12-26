// 本机模型部署：硬件画像、可部署模型推荐、Ollama 运行时探测与一键部署。
// 零新增依赖；只监听 127.0.0.1，模型标签严格白名单，所有命令走参数数组。
import fs from 'fs'
import os from 'os'
import path from 'path'
import { execFileSync, spawn } from 'child_process'

export const OLLAMA_ENDPOINT = 'http://127.0.0.1:11434'
export const OLLAMA_API = `${OLLAMA_ENDPOINT}/v1`

export interface LocalHardware {
  platform: string
  arch: string
  cpu: string
  logicalCores: number
  totalMemGb: number
  freeMemGb: number
  diskFreeGb: number
  gpu: {
    name: string
    vramGb: number
    freeVramGb: number
    driver: string
    computeCap: string
  } | null
  cudaVersion: string | null
}

export interface LocalModelOption {
  tag: string
  label: string
  purpose: 'chat' | 'vision' | 'embed'
  sizeGb: number
  fitsVram: boolean
  needsOffload: boolean
  recommended: boolean
  reason: string
  context: string
  hfRepo?: string
  hfFile?: string
}

export interface LocalRuntimeStatus {
  installed: boolean
  binary: string | null
  running: boolean
  endpoint: string
  managedPid: number | null
  models: string[]
}

export interface LocalDeployResult {
  ok: boolean
  tag: string
  endpoint: string
  apiModel: string
  error?: string
  log?: string
}

const MODEL_CATALOG: Array<Omit<LocalModelOption, 'fitsVram' | 'needsOffload' | 'recommended'>> = [
  {
    tag: 'qwen3.5:4b-q4_K_M',
    label: 'Qwen3.5 4B · Q4_K_M（文/图/视频）',
    purpose: 'chat',
    sizeGb: 2.6,
    reason: '原生多模态 + 工具调用 + 262K 上下文；一个模型同时覆盖对话、看图与 OCR，4GB 显存全量装入',
    context: '262K',
    hfRepo: 'unsloth/Qwen3.5-4B-GGUF',
    hfFile: 'Qwen3.5-4B-Q4_K_M.gguf',
  },
  {
    tag: 'qwen3:4b-instruct-2507-q4_K_M',
    label: 'Qwen3 4B Instruct 2507 · Q4_K_M',
    purpose: 'chat',
    sizeGb: 2.3,
    reason: '纯文本更省显存，中文对话与工具调用均衡；非思考模式延迟低',
    context: '256K',
    hfRepo: 'unsloth/Qwen3-4B-Instruct-2507-GGUF',
    hfFile: 'Qwen3-4B-Instruct-2507-Q4_K_M.gguf',
  },
  {
    tag: 'qwen3:4b-q4_K_M',
    label: 'Qwen3 4B · Q4_K_M',
    purpose: 'chat',
    sizeGb: 2.6,
    reason: '支持思考/非思考切换，适合需要推理的复杂任务',
    context: '32K',
    hfRepo: 'unsloth/Qwen3-4B-GGUF',
    hfFile: 'Qwen3-4B-Q4_K_M.gguf',
  },
  {
    tag: 'qwen3:1.7b',
    label: 'Qwen3 1.7B · Q4_K_M',
    purpose: 'chat',
    sizeGb: 1.2,
    reason: '极速轻量，显存占用低，适合高频短对话',
    context: '32K',
  },
  {
    tag: 'qwen2.5:7b-q4_K_M',
    label: 'Qwen2.5 7B · Q4_K_M',
    purpose: 'chat',
    sizeGb: 4.7,
    reason: '中文写作与长文本更强；超出 4GB 显存，需 GPU+CPU 混合卸载',
    context: '32K',
  },
  {
    tag: 'qwen3:8b-q4_K_M',
    label: 'Qwen3 8B · Q4_K_M',
    purpose: 'chat',
    sizeGb: 5.2,
    reason: '综合质量更高；需混合卸载，速度低于 4B',
    context: '32K',
  },
  {
    tag: 'qwen2.5vl:3b-q4_K_M',
    label: 'Qwen2.5-VL 3B · Q4_K_M',
    purpose: 'vision',
    sizeGb: 3.1,
    reason: '视觉理解与图片转描述；配合图文素材检索',
    context: '8K',
  },
  {
    tag: 'bge-m3',
    label: 'BGE-M3 · Embedding',
    purpose: 'embed',
    sizeGb: 1.2,
    reason: '中文多语言向量化，1024 维 dense + sparse 混合检索（仅文本）',
    context: '8K',
  },
]

function runQuiet(cmd: string, args: string[], timeout = 2500): string | null {
  try {
    return execFileSync(cmd, args, {
      encoding: 'utf8',
      timeout,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    }).trim()
  } catch {
    return null
  }
}

function detectGpu(): LocalHardware['gpu'] {
  const csv = runQuiet('nvidia-smi', [
    '--query-gpu=name,memory.total,memory.free,driver_version,compute_cap',
    '--format=csv,noheader,nounits',
  ])
  if (!csv) return null
  const line = csv.split(/\r?\n/)[0]
  const parts = line.split(',').map((s) => s.trim())
  if (parts.length < 5) return null
  const vramMb = Number(parts[1])
  const freeMb = Number(parts[2])
  if (!Number.isFinite(vramMb)) return null
  return {
    name: parts[0],
    vramGb: Math.round((vramMb / 1024) * 10) / 10,
    freeVramGb: Number.isFinite(freeMb) ? Math.round((freeMb / 1024) * 10) / 10 : 0,
    driver: parts[3],
    computeCap: parts[4],
  }
}

export function probeHardware(): LocalHardware {
  const cpus = os.cpus()
  const gpu = detectGpu()
  let cudaVersion: string | null = null
  const ver = runQuiet('nvidia-smi', [])
  const m = ver && ver.match(/CUDA UMD Version:\s*([\d.]+)/)
  if (m) cudaVersion = m[1]
  let diskFreeGb = 0
  try {
    const stats = fs.statfsSync(os.homedir())
    diskFreeGb = Math.round(((stats.bavail * stats.bsize) / 1024 ** 3) * 10) / 10
  } catch {
    diskFreeGb = 0
  }
  return {
    platform: os.platform(),
    arch: os.arch(),
    cpu: cpus[0]?.model || 'unknown',
    logicalCores: cpus.length,
    totalMemGb: Math.round((os.totalmem() / 1024 ** 3) * 10) / 10,
    freeMemGb: Math.round((os.freemem() / 1024 ** 3) * 10) / 10,
    diskFreeGb,
    gpu,
    cudaVersion,
  }
}

export function recommendLocalModels(hw: LocalHardware = probeHardware()): LocalModelOption[] {
  const vram = hw.gpu?.vramGb ?? 0
  const mem = hw.totalMemGb
  const first = MODEL_CATALOG.find((m) => m.purpose === 'chat' && m.sizeGb <= vram)
  return MODEL_CATALOG.map((m) => {
    const fitsVram = m.sizeGb <= Math.max(0, vram - 0.3)
    const needsOffload = !fitsVram && m.sizeGb <= mem - 3
    return {
      ...m,
      fitsVram,
      needsOffload,
      recommended: first ? m.tag === first.tag : m.tag === 'qwen3:1.7b',
    }
  })
}

export function isValidModelTag(tag: string): boolean {
  return /^[a-z0-9][a-z0-9._:-]{0,120}$/i.test(tag) && !tag.includes('..')
}

export function findOllamaBinary(): string | null {
  const found = process.platform === 'win32'
    ? runQuiet('where', ['ollama'], 1500)
    : runQuiet('which', ['ollama'], 1500)
  if (found) {
    const first = found.split(/\r?\n/)[0]?.trim()
    if (first && fs.existsSync(first)) return first
  }
  const candidates = process.platform === 'win32'
    ? [
        path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Ollama', 'ollama.exe'),
        path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Ollama', 'ollama.exe'),
      ]
    : ['/usr/local/bin/ollama', '/opt/homebrew/bin/ollama', '/usr/bin/ollama']
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c
  }
  return null
}

async function ollamaTags(): Promise<string[]> {
  try {
    const r = await fetch(`${OLLAMA_ENDPOINT}/api/tags`, {
      signal: AbortSignal.timeout(1500),
    })
    if (!r.ok) return []
    const data = await r.json() as { models?: Array<{ name?: string }> }
    return (data.models || []).map((m) => String(m.name || '')).filter(Boolean)
  } catch {
    return []
  }
}

function pidFile(): string {
  return path.join(os.homedir(), '.moe', 'local-ollama.pid')
}

function logFile(): string {
  return path.join(os.homedir(), '.moe', 'logs', 'ollama.log')
}

function readManagedPid(): number | null {
  try {
    const raw = fs.readFileSync(pidFile(), 'utf8').trim()
    const pid = Number(raw)
    if (Number.isInteger(pid) && pid > 0) return pid
  } catch {
    // 未由 MoE 启动
  }
  return null
}

export async function getLocalRuntimeStatus(): Promise<LocalRuntimeStatus> {
  const binary = findOllamaBinary()
  const models = await ollamaTags()
  return {
    installed: !!binary,
    binary,
    running: await isOllamaUp(),
    endpoint: OLLAMA_API,
    managedPid: readManagedPid(),
    models,
  }
}

async function isOllamaUp(): Promise<boolean> {
  try {
    const r = await fetch(`${OLLAMA_ENDPOINT}/api/tags`, { signal: AbortSignal.timeout(1200) })
    return r.ok
  } catch {
    return false
  }
}

export function getOllamaInstallCommand(): string {
  if (process.platform === 'win32') return 'winget install Ollama.Ollama'
  if (process.platform === 'darwin') return 'brew install ollama'
  return 'curl -fsSL https://ollama.com/install.sh | sh'
}

async function ensureOllamaRunning(binary: string): Promise<{ ok: boolean; error?: string }> {
  if (await isOllamaUp()) return { ok: true }
  fs.mkdirSync(path.dirname(logFile()), { recursive: true })
  const fd = fs.openSync(logFile(), 'a')
  try {
    const child = spawn(binary, ['serve'], {
      detached: true,
      windowsHide: true,
      stdio: ['ignore', fd, fd],
      env: { ...process.env, OLLAMA_HOST: '127.0.0.1:11434' },
    })
    child.unref()
    if (child.pid) fs.writeFileSync(pidFile(), String(child.pid), 'utf8')
  } finally {
    fs.closeSync(fd)
  }
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 300))
    if (await isOllamaUp()) return { ok: true }
  }
  return { ok: false, error: 'Ollama 服务启动超时，请查看 ~/.moe/logs/ollama.log' }
}

function runOllama(binary: string, args: string[], timeoutMs: number): Promise<{ code: number; log: string }> {
  return new Promise((resolve) => {
    const child = spawn(binary, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, OLLAMA_HOST: '127.0.0.1:11434' },
    })
    let log = ''
    const push = (b: Buffer) => {
      if (log.length < 32000) log += b.toString('utf8')
    }
    child.stdout?.on('data', push)
    child.stderr?.on('data', push)
    const timer = setTimeout(() => {
      try {
        if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
        else child.kill('SIGKILL')
      } catch {
        // 已退出
      }
      resolve({ code: -1, log: log + '\n[timeout]' })
    }, timeoutMs)
    child.on('error', (e) => {
      clearTimeout(timer)
      resolve({ code: -1, log: log + '\n' + e.message })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code: code ?? -1, log })
    })
  })
}

/** 一键部署：确保 Ollama 运行并拉取指定模型，返回可直接写入对话配置的端点 */
export async function deployLocalModel(tag: string): Promise<LocalDeployResult> {
  if (!isValidModelTag(tag)) {
    return { ok: false, tag, endpoint: OLLAMA_API, apiModel: tag, error: '非法模型名' }
  }
  const binary = findOllamaBinary()
  if (!binary) {
    return {
      ok: false,
      tag,
      endpoint: OLLAMA_API,
      apiModel: tag,
      error: `未检测到 Ollama，请先安装：${getOllamaInstallCommand()}`,
    }
  }
  const up = await ensureOllamaRunning(binary)
  if (!up.ok) {
    return { ok: false, tag, endpoint: OLLAMA_API, apiModel: tag, error: up.error }
  }
  const pulled = await runOllama(binary, ['pull', tag], 10 * 60 * 1000)
  if (pulled.code !== 0) {
    return {
      ok: false,
      tag,
      endpoint: OLLAMA_API,
      apiModel: tag,
      error: `模型拉取失败（退出码 ${pulled.code}）`,
      log: pulled.log.slice(-2000),
    }
  }
  return { ok: true, tag, endpoint: OLLAMA_API, apiModel: tag, log: pulled.log.slice(-800) }
}

/** 只停止由 MoE 启动的 Ollama 进程，不碰用户自己开的服务 */
export function stopManagedOllama(): { ok: boolean; error?: string } {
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
