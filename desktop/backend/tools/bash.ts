// bash 工具:执行 shell 命令(Linux/Mac/Git Bash/Windows cmd)
// 安全:超时 + 输出截断 + 工作目录限定;暂不做完整沙箱(后续可加 deno/容器)
// 阶段 1: description 参数、run_in_background 后台执行、isReadOnly 只读命令自动放行、大输出落盘
import { spawn, type ChildProcess } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { _resolve, type ToolDef } from './workspace'

const DEFAULT_TIMEOUT = 30000
const MAX_OUTPUT = 100000
const MAX_BG_JOBS = 3

// 只读命令首 token 白名单（isReadOnly 判定）
const READONLY_CMD = new Set([
  'git', 'ls', 'pwd', 'cat', 'head', 'tail', 'grep', 'rg', 'find', 'echo', 'which', 'type',
  'dir', 'Get-ChildItem', 'gci', 'Get-Content', 'gc', 'Get-Location', 'gl', 'Get-Process',
  'gps', 'Test-Path', 'Get-Command', 'Get-Item', 'Get-ChildItem', 'Select-String',
  'git-status', 'git-diff', 'git-log', 'Get-Help', 'whoami', 'env', 'printenv', 'wmic',
])

// 破坏性子串：命中即不算只读（v1 保守判定）
// 反引号与 $(...) 命令替换同样视为破坏性：即使首 token 只读，内部仍可执行任意命令
const DESTRUCTIVE_PATTERNS = [
  'rm ', 'rmdir', 'del ', 'Remove-Item', 'Remove-Item', 'clear', 'truncate', 'mkfs',
  'git push', 'git commit', 'git reset', 'git checkout', 'git clean', 'git revert',
  'git merge', 'git rebase', 'git tag -d', 'git branch -D', 'git rm', 'git mv', '>', '>>',
  '|', '&', ';', 'kill', 'taskkill', 'Stop-Process', 'Set-Content', 'sc ', 'Add-Content',
  'Move-Item', 'Copy-Item', 'New-Item', 'Remove-Item',
  '`', '$(',
]

/** 命令是否只读（权限引擎自动放行判定） */
export function isReadOnlyCommand(command: string): boolean {
  const trimmed = command.trim()
  if (!trimmed) return false
  const first = trimmed.split(/\s+/)[0]
  if (!READONLY_CMD.has(first)) return false
  for (const p of DESTRUCTIVE_PATTERNS) {
    if (trimmed.includes(p)) return false
  }
  return true
}

// Windows 下 SIGTERM 对 cmd/子进程树无效，用 taskkill /T 连根杀；
// 其他平台保持信号终止
function killChildTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (process.platform === 'win32' && child.pid) {
    try {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'])
      return
    } catch (_e) {
      /* 降级为信号 */
    }
  }
  child.kill(signal)
}

export interface ShellRunOptions {
  command: string
  cwd: string
  timeout?: number
  onPartial?: (chunk: string) => void
  isPowershell?: boolean
}

export interface ShellRunResult {
  code: number | null
  out: string
  killed: boolean
}

/** 前台执行 shell 命令，输出截断到 MAX_OUTPUT */
export function runShell(opts: ShellRunOptions): Promise<ShellRunResult> {
  const { command, cwd, isPowershell } = opts
  const timeout = Math.min(opts.timeout ?? DEFAULT_TIMEOUT, 120000)
  return new Promise<ShellRunResult>((resolve) => {
    const isWin = process.platform === 'win32'
    const shell = isPowershell
      ? 'powershell.exe'
      : isWin
        ? (process.env.COMSPEC || 'cmd.exe')
        : '/bin/bash'
    const shellArgs = isPowershell
      ? ['-NoProfile', '-NonInteractive', '-Command', command]
      : isWin
        ? ['/c', command]
        : ['-c', command]
    const child = spawn(shell, shellArgs, { cwd, env: { ...process.env } })
    let stdout = ''
    let stderr = ''
    let killed = false
    let partialBuf = ''
    const timer = setTimeout(() => {
      killed = true
      killChildTree(child, 'SIGTERM')
    }, timeout)

    child.stdout.on('data', (d: Buffer) => {
      if (stdout.length < MAX_OUTPUT * 2) stdout += d
      if (opts.onPartial) {
        partialBuf += d.toString('utf8')
        const nl = partialBuf.lastIndexOf('\n')
        if (nl >= 0) {
          opts.onPartial(partialBuf.slice(0, nl))
          partialBuf = partialBuf.slice(nl + 1)
        }
      }
    })
    child.stderr.on('data', (d: Buffer) => {
      if (stderr.length < MAX_OUTPUT) stderr += d
    })
    child.on('error', (e) => {
      clearTimeout(timer)
      resolve({ code: null, out: `Error: ${e.message}`, killed })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (opts.onPartial && partialBuf) opts.onPartial(partialBuf)
      let out = stdout
      if (stderr) out += `\n[stderr]\n${stderr}`
      if (out.length > MAX_OUTPUT) out = out.slice(0, MAX_OUTPUT) + '\n[truncated]'
      if (killed) out += `\n[timeout after ${timeout}ms]`
      resolve({ code, out, killed })
    })
  })
}

// ===== 后台任务 =====
const bgJobs = new Map<string, { pid?: number; logPath: string }>()

function startBackground(opts: ShellRunOptions): string {
  if (bgJobs.size >= MAX_BG_JOBS) throw new Error(`too many background jobs (max ${MAX_BG_JOBS})`)
  const logPath = path.join(
    os.tmpdir(),
    'moe-bg',
    `bg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.log`
  )
  fs.mkdirSync(path.dirname(logPath), { recursive: true })
  const stream = fs.createWriteStream(logPath, { flags: 'a' })
  const jobId = `bg-${Date.now().toString(36)}`
  void runShell({ ...opts, onPartial: undefined }).then((r) => {
    stream.write(`[exit ${r.code}]${r.killed ? ' [killed]' : ''}\n`)
    stream.end()
    bgJobs.delete(jobId)
  })
  bgJobs.set(jobId, { logPath })
  return `[background job started] id=${jobId} log=${logPath}\n(use: read log via read_file; max ${MAX_BG_JOBS} concurrent)`
}

function shellToolDef(
  name: 'bash' | 'powershell',
  description: string
): ToolDef {
  const isPs = name === 'powershell'
  return {
    name,
    description,
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: `${isPs ? 'PowerShell' : 'shell'} 命令(支持管道、重定向)` },
        description: { type: 'string', description: '命令意图说明(审计用,必填建议)' },
        timeout: {
          type: 'number',
          description: '超时毫秒,默认 30000,上限 120000',
          default: 30000,
        },
        cwd: {
          type: 'string',
          description: '工作目录(相对工作区根),默认工作区根',
        },
        run_in_background: {
          type: 'boolean',
          description: 'true 时后台执行不等待,返回 job id + 日志路径(并发上限 3)',
          default: false,
        },
      },
      required: ['command'],
    },
    category: 'shell',
    needsWorkspace: true,
    truncate: 'tail',
    maxResultSizeChars: 50000,
    isEnabled: isPs ? () => process.platform === 'win32' : undefined,
    isReadOnly: (args) => isReadOnlyCommand(String(args.command || '')),
    async invoke(args, _signal, onPartial) {
      const command = String(args.command || '')
      if (!command) throw new Error('command is required')
      const timeout = (args.timeout as number) ?? DEFAULT_TIMEOUT
      const cwd = args.cwd ? _resolve(String(args.cwd)) : _resolve('.')
      const bg = args.run_in_background === true
      if (bg) return startBackground({ command, cwd, timeout, isPowershell: isPs })
      const r = await runShell({ command, cwd, timeout, onPartial, isPowershell: isPs })
      return `[exit ${r.code}]\n${r.out}`
    },
  }
}

export const bashTool: ToolDef = shellToolDef(
  'bash',
  '执行 shell 命令(非交互;Windows 下走 cmd)。只读命令(git status/ls/cat 等)自动放行;可后台执行;默认超时 30s。'
)

export const powershellTool: ToolDef = shellToolDef(
  'powershell',
  '执行 PowerShell 命令(Windows 专属,非 Windows 平台自动禁用)。只读命令自动放行;可后台执行;默认超时 30s。'
)
