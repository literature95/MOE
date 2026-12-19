// git 工具集（阶段 2）：git_status / git_diff / git_log / git_commit
// 直接用 spawn('git', args) 参数数组调用（不经 shell，防注入）；只读三件套 readonly+planSafe，commit 默认 ask
import { spawn, type ChildProcess } from 'child_process'
import { _resolve, type ToolDef } from './workspace'

const MAX_OUT = 20 * 1024 * 1024
const DEFAULT_TIMEOUT = 30000

function killTree(child: ChildProcess): void {
  if (process.platform === 'win32' && child.pid) {
    try {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'])
      return
    } catch (_e) {
      /* 降级 */
    }
  }
  child.kill('SIGTERM')
}

export function spawnGit(args: string[], cwd: string, timeout = DEFAULT_TIMEOUT): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn('git', args, { cwd, env: { ...process.env } })
    let stdout = ''
    let stderr = ''
    let killed = false
    const timer = setTimeout(() => {
      killed = true
      killTree(child)
    }, timeout)
    child.stdout.on('data', (d: Buffer) => {
      if (stdout.length < MAX_OUT) stdout += d
    })
    child.stderr.on('data', (d: Buffer) => {
      if (stderr.length < MAX_OUT) stderr += d
    })
    child.on('error', (e) => {
      clearTimeout(timer)
      resolve({ code: null, out: `git not available: ${e.message}` })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      let out = stdout
      if (stderr) out += `\n[stderr]\n${stderr}`
      if (killed) out += `\n[timeout after ${timeout}ms]`
      resolve({ code, out })
    })
  })
}

const gitStatusTool: ToolDef = {
  name: 'git_status',
  description: '查看工作区 git 仓库状态（--short --branch）。只读。',
  parameters: {
    type: 'object',
    properties: {},
  },
  category: 'exec',
  planSafe: true,
  needsWorkspace: true,
  concurrent: true,
  truncate: 'head',
  async invoke() {
    const r = await spawnGit(['status', '--short', '--branch'], _resolve('.'))
    return `[exit ${r.code}]\n${r.out}` || '(empty)'
  },
}

const gitDiffTool: ToolDef = {
  name: 'git_diff',
  description: '查看工作区 git diff（未暂存；staged=true 时查看暂存区 diff；path 可选限定文件）。只读。',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '限定文件路径(相对工作区根)' },
      staged: { type: 'boolean', description: 'true 查看 --cached 暂存区 diff', default: false },
    },
  },
  category: 'exec',
  planSafe: true,
  needsWorkspace: true,
  concurrent: true,
  truncate: 'head',
  maxResultSizeChars: 10000,
  async invoke(args) {
    const gitArgs: string[] = ['diff']
    if (args.staged === true) gitArgs.push('--cached')
    if (args.path) gitArgs.push('--', String(args.path))
    const r = await spawnGit(gitArgs, _resolve('.'))
    const out = r.out.trim()
    return `[exit ${r.code}]\n${out || '(no diff)'}`
  },
}

const gitLogTool: ToolDef = {
  name: 'git_log',
  description: '查看 git 提交历史（--oneline，limit ≤50）。只读。',
  parameters: {
    type: 'object',
    properties: {
      limit: { type: 'number', description: '最多显示条数(1-50),默认 20', default: 20 },
    },
  },
  category: 'exec',
  planSafe: true,
  needsWorkspace: true,
  concurrent: true,
  truncate: 'head',
  async invoke(args) {
    const limit = Math.min(Math.max((args.limit as number) ?? 20, 1), 50)
    const r = await spawnGit(['log', '--oneline', '--decorate', `-n${limit}`], _resolve('.'))
    const out = r.out.trim()
    return `[exit ${r.code}]\n${out || '(no commits yet)'}`
  },
}

const gitCommitTool: ToolDef = {
  name: 'git_commit',
  description:
    '提交 git 变更：paths 提供时先暂存这些文件再提交（`git add -- <paths>` + `git commit -m`），否则只提交已暂存内容。默认需用户批准。',
  parameters: {
    type: 'object',
    properties: {
      message: { type: 'string', description: '提交信息' },
      paths: {
        type: 'array',
        items: { type: 'string' },
        description: '要暂存并提交的文件路径(相对工作区根),缺省只提交已暂存内容',
      },
    },
    required: ['message'],
  },
  category: 'exec',
  needsWorkspace: true,
  truncate: 'none',
  async invoke(args) {
    const message = String(args.message || '').trim()
    if (!message) throw new Error('message is required')
    const paths = Array.isArray(args.paths) ? args.paths.map(String) : []
    let out = ''
    if (paths.length > 0) {
      const add = await spawnGit(['add', '--', ...paths], _resolve('.'))
      if (add.code !== 0) return `[git add failed, exit ${add.code}]\n${add.out}`
      out += `[staged ${paths.length} path(s)]\n`
    }
    const commit = await spawnGit(['commit', '-m', message], _resolve('.'))
    return `[exit ${commit.code}]\n${out}${commit.out.trim()}`
  },
}

export const GIT_TOOLS: ToolDef[] = [gitStatusTool, gitDiffTool, gitLogTool, gitCommitTool]
