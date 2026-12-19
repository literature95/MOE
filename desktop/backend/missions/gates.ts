// 确定性验收（Quality Gate）：shell 命令退出码 0 通过；支持冻结路径防作弊；输出尾部作为下一轮输入
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { spawn } from 'child_process'
import {
  DEFAULT_GATE_RETRIES,
  DEFAULT_GATE_TIMEOUT_MS,
  MAX_GATE_OUTPUT_TAIL,
  MAX_GATE_TIMEOUT_MS,
  type GateResult,
  type Mission,
  type QualityGate,
} from './types'

const FREEZE_SKIP_DIRS = new Set([
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  'node_modules',
  '.git',
])
const MAX_FREEZE_ENTRIES = 10_000
const MAX_COLLECT_CHARS = 2_000_000

export interface GateRunResult {
  gateId: string
  command: string
  ok: boolean
  exitCode: number | null
  outputTail: string
  durationMs: number
  frozenViolation?: string
  consecutiveFailures: number
  exhausted: boolean
  at: string
}

export interface GatesOutcome {
  ok: boolean
  results: GateRunResult[]
  /** 任一 gate 连续失败达到重试上限 → 任务应暂停 */
  exhausted: boolean
}

function sha256File(file: string): string {
  const h = crypto.createHash('sha256')
  h.update(fs.readFileSync(file))
  return h.digest('hex')
}

function walkFiles(abs: string, rel: string, out: Array<{ abs: string; rel: string }>, budget: { n: number }): void {
  if (budget.n > MAX_FREEZE_ENTRIES) return
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(abs, { withFileTypes: true })
  } catch (_e) {
    return
  }
  for (const e of entries) {
    if (budget.n > MAX_FREEZE_ENTRIES) return
    if (e.isSymbolicLink()) continue
    const childAbs = path.join(abs, e.name)
    const childRel = rel ? `${rel}/${e.name}` : e.name
    if (e.isDirectory()) {
      if (FREEZE_SKIP_DIRS.has(e.name)) continue
      walkFiles(childAbs, childRel, out, budget)
    } else if (e.isFile()) {
      out.push({ abs: childAbs, rel: childRel })
      budget.n++
    }
  }
}

export interface FreezeSnapshotResult {
  ok: boolean
  snapshot: Record<string, string>
  error?: string
}

/** 对冻结路径做 sha256 快照（文件按内容；目录递归，跳过缓存目录） */
export function snapshotFrozen(frozenPaths: string[], cwd: string): FreezeSnapshotResult {
  const snapshot: Record<string, string> = {}
  const budget = { n: 0 }
  for (const raw of frozenPaths) {
    const abs = path.resolve(cwd, raw)
    let st: fs.Stats
    try {
      st = fs.statSync(abs)
    } catch (_e) {
      return { ok: false, snapshot: {}, error: `冻结路径不存在: ${raw}` }
    }
    if (st.isFile()) {
      snapshot[path.relative(cwd, abs).replace(/\\/g, '/')] = sha256File(abs)
    } else if (st.isDirectory()) {
      const files: Array<{ abs: string; rel: string }> = []
      walkFiles(abs, path.relative(cwd, abs).replace(/\\/g, '/'), files, budget)
      for (const f of files) snapshot[f.rel.replace(/\\/g, '/')] = sha256File(f.abs)
    }
  }
  if (budget.n > MAX_FREEZE_ENTRIES) {
    return { ok: false, snapshot: {}, error: `冻结目录条目超过上限 ${MAX_FREEZE_ENTRIES}` }
  }
  return { ok: true, snapshot }
}

/** 校验冻结路径：返回违规描述（空串=未违规） */
export function verifyFrozen(frozenPaths: string[], expected: Record<string, string>, cwd: string): string {
  const now = snapshotFrozen(frozenPaths, cwd)
  if (!now.ok) return now.error || '冻结路径校验失败'
  const problems: string[] = []
  for (const [k, h] of Object.entries(expected)) {
    if (!(k in now.snapshot)) problems.push(`删除: ${k}`)
    else if (now.snapshot[k] !== h) problems.push(`修改: ${k}`)
  }
  for (const k of Object.keys(now.snapshot)) {
    if (!(k in expected)) problems.push(`新增: ${k}`)
  }
  if (!problems.length) return ''
  return `冻结路径被改动（${problems.slice(0, 8).join(', ')}${problems.length > 8 ? ` 等 ${problems.length} 处` : ''}），请恢复原样后重试`
}

function killTree(child: ReturnType<typeof spawn>): void {
  if (child.pid === undefined) return
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
    } else {
      child.kill('SIGTERM')
      setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch (_e) {
          /* 已退出 */
        }
      }, 2000).unref?.()
    }
  } catch (_e) {
    /* 忽略 */
  }
}

export interface CommandResult {
  exitCode: number | null
  output: string
  timedOut: boolean
  durationMs: number
}

/** 执行一条验收命令（独立 shell，不经过权限弹窗） */
export function runGateCommand(
  command: string,
  cwd: string,
  timeoutMs = DEFAULT_GATE_TIMEOUT_MS,
  signal?: AbortSignal
): Promise<CommandResult> {
  const started = Date.now()
  const timeout = Math.min(Math.max(1000, timeoutMs), MAX_GATE_TIMEOUT_MS)
  return new Promise((resolve) => {
    const isWin = process.platform === 'win32'
    let out = ''
    let settled = false
    // Windows 下不能把整条命令当参数传给 cmd /c（内部引号会被破坏），交给 shell:true 按原样执行
    const child = isWin
      ? spawn(command, {
          cwd,
          env: { ...process.env },
          stdio: ['ignore', 'pipe', 'pipe'],
          shell: true,
        })
      : spawn('/bin/bash', ['-c', command], {
          cwd,
          env: { ...process.env },
          stdio: ['ignore', 'pipe', 'pipe'],
        })
    const finish = (exitCode: number | null, timedOut: boolean): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve({ exitCode, output: out, timedOut, durationMs: Date.now() - started })
    }
    const timer = setTimeout(() => {
      killTree(child)
      finish(null, true)
    }, timeout)
    const onAbort = (): void => {
      killTree(child)
      finish(null, true)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    const append = (d: Buffer): void => {
      if (out.length < MAX_COLLECT_CHARS) out += d.toString('utf8')
    }
    child.stdout?.on('data', append)
    child.stderr?.on('data', append)
    child.on('error', (e) => {
      out += `\n[spawn error] ${e.message}`
      finish(null, false)
    })
    child.on('close', (code) => finish(code, false))
  })
}

function tail(text: string, max = MAX_GATE_OUTPUT_TAIL): string {
  const t = String(text || '').trim()
  return t.length <= max ? t : `...(前 ${t.length - max} 字符省略)\n` + t.slice(-max)
}

/** 执行单个 gate（含冻结快照/校验、失败计数、重试上限判定），原地更新 gate 运行态 */
export async function runGate(
  gate: QualityGate,
  baseCwd: string,
  signal?: AbortSignal
): Promise<GateRunResult> {
  const cwd = gate.cwd ? path.resolve(baseCwd, gate.cwd) : baseCwd
  const retries = gate.retries ?? DEFAULT_GATE_RETRIES
  const now = (): string => new Date().toISOString()
  let frozenViolation = ''
  let exitCode: number | null = null
  let output = ''
  let durationMs = 0
  let ok = false

  // ① 冻结路径：首次执行前建快照；之后每次执行前先校验
  if (gate.frozenPaths?.length) {
    if (!gate.frozenSnapshot) {
      const snap = snapshotFrozen(gate.frozenPaths, cwd)
      if (!snap.ok) {
        frozenViolation = snap.error || '冻结快照失败'
      } else {
        gate.frozenSnapshot = snap.snapshot
      }
    } else {
      frozenViolation = verifyFrozen(gate.frozenPaths, gate.frozenSnapshot, cwd)
    }
  }

  // ② 未被冻结校验拦截才执行命令
  if (!frozenViolation) {
    const r = await runGateCommand(gate.command, cwd, gate.timeoutMs ?? DEFAULT_GATE_TIMEOUT_MS, signal)
    exitCode = r.exitCode
    durationMs = r.durationMs
    output = r.output + (r.timedOut ? `\n[gate timeout after ${gate.timeoutMs ?? DEFAULT_GATE_TIMEOUT_MS}ms]` : '')
    ok = !r.timedOut && r.exitCode === 0
    // ③ 执行后再校验一次：跑完把检查物改回去也算违规
    if (ok && gate.frozenPaths?.length && gate.frozenSnapshot) {
      const v = verifyFrozen(gate.frozenPaths, gate.frozenSnapshot, cwd)
      if (v) {
        frozenViolation = v
        ok = false
      }
    }
  }

  const result: GateResult = {
    ok,
    exitCode,
    outputTail: frozenViolation ? frozenViolation : tail(output),
    at: now(),
    durationMs,
    frozenViolation: frozenViolation || undefined,
  }
  gate.lastResult = result
  gate.consecutiveFailures = ok ? 0 : (gate.consecutiveFailures || 0) + 1
  return {
    gateId: gate.id,
    command: gate.command,
    ok,
    exitCode,
    outputTail: result.outputTail,
    durationMs,
    frozenViolation: frozenViolation || undefined,
    consecutiveFailures: gate.consecutiveFailures,
    exhausted: gate.consecutiveFailures >= Math.max(1, retries),
    at: result.at,
  }
}

/** 依次执行任务的全部 gate；无 gate 视为通过 */
export async function runGates(mission: Mission, signal?: AbortSignal): Promise<GatesOutcome> {
  const gates = mission.acceptance?.gates || []
  if (!gates.length) return { ok: true, results: [], exhausted: false }
  const baseCwd = mission.workspace || process.cwd()
  const results: GateRunResult[] = []
  let allOk = true
  let exhausted = false
  for (const gate of gates) {
    if (signal?.aborted) {
      results.push({
        gateId: gate.id,
        command: gate.command,
        ok: false,
        exitCode: null,
        outputTail: 'aborted',
        durationMs: 0,
        consecutiveFailures: gate.consecutiveFailures || 0,
        exhausted: false,
        at: new Date().toISOString(),
      })
      allOk = false
      continue
    }
    const r = await runGate(gate, baseCwd, signal)
    results.push(r)
    if (!r.ok) allOk = false
    if (r.exhausted) exhausted = true
  }
  return { ok: allOk, results, exhausted }
}

/** 把失败的 gate 输出格式化成续跑提示里的段落 */
export function formatGateFailures(results: GateRunResult[]): string {
  const failed = results.filter((r) => !r.ok)
  if (!failed.length) return ''
  return failed
    .map(
      (r) =>
        `### 验收命令失败：\`${r.command}\`（gate ${r.gateId}，退出码 ${r.exitCode ?? 'null'}）\n${r.outputTail || '(无输出)'}`
    )
    .join('\n\n')
}
