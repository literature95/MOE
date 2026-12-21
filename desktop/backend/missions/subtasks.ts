// 子 Agent 并行编排：把一个大目标拆成多个子任务（Mission），每个子任务在独立工作区里并行推进；
// 子任务全部落定后唤醒父任务汇总；子任务提问/决策门待裁决时也会立即唤醒父任务处理。仿 Orca 的多 Agent 协作模式。
// 工作区隔离（P1）：git 仓库 → 独立 git worktree（记录 base ref、共享 node_modules、复制 .worktreeinclude 列出的文件）；
// 非 git 工作区 → 独立目录副本（排除依赖/缓存）；创建失败才回退共享父目录并给出警告。
import { execFileSync } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { appendEvent, listMissions, loadMission, saveMission } from './store'
import { hasPendingAsk, openDecisionGates, type Mission, type MissionStatus } from './types'

export function getWorktreesDir(): string {
  return process.env.MOE_WORKTREES_DIR || path.join(os.homedir(), '.moe-agent', 'worktrees')
}

export interface SubtaskWorkspace {
  workspace: string
  isolated: boolean
  branch?: string
  mode: 'worktree' | 'copy' | 'shared'
  /** worktree 的起点提交（base ref 解析后的 sha） */
  baseRef?: string
  /** 从父工作区共享（链接）进来的目录 */
  shared?: string[]
  /** 从父工作区复制进来的文件（.worktreeinclude） */
  copied?: string[]
  /** 回退/降级时的警告 */
  warning?: string
}

/** 复制模式排除的目录（依赖、缓存、构建产物） */
const COPY_EXCLUDE_DIRS = new Set([
  'node_modules',
  '.git',
  '.cache',
  'dist',
  'build',
  'out',
  '.next',
  '.nuxt',
  '__pycache__',
  '.venv',
  'venv',
  'target',
])

/** worktree 自动共享的依赖目录 */
const SHARED_DIRS = ['node_modules', '.cache']

function safeShort(id: string): string {
  return (
    id
      .replace(/^m-/, '')
      .replace(/[^a-zA-Z0-9_-]/g, '')
      .slice(0, 18) || 'task'
  )
}

/** 清掉 GIT_* 环境变量（git hook 里会注入 GIT_DIR/GIT_INDEX_FILE 等，导致子命令跑错仓库） */
export function cleanGitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  for (const k of Object.keys(env)) {
    if (k.startsWith('GIT_')) delete env[k]
  }
  return env
}

/** 解析 base ref 为提交 sha；缺省 HEAD；非法 ref 抛错 */
export function resolveGitBase(repo: string, baseRef?: string): string {
  const ref = String(baseRef || 'HEAD').trim() || 'HEAD'
  const sha = execFileSync('git', ['-C', repo, 'rev-parse', '--verify', `${ref}^{commit}`], {
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 15000,
    env: cleanGitEnv(),
  }).trim()
  if (!sha) throw new Error(`无法解析 base ref：${ref}`)
  return sha
}

/** 把父工作区里的依赖目录共享到新 worktree（Windows 用 junction，POSIX 用 symlink） */
function shareDepsIntoWorktree(repoRoot: string, ws: string): string[] {
  const shared: string[] = []
  for (const name of SHARED_DIRS) {
    const src = path.join(repoRoot, name)
    const dest = path.join(ws, name)
    try {
      if (!fs.existsSync(src) || !fs.statSync(src).isDirectory()) continue
      if (fs.existsSync(dest)) continue
      fs.symlinkSync(src, dest, process.platform === 'win32' ? 'junction' : 'dir')
      shared.push(name)
    } catch (_e) {
      /* 共享失败不影响主流程（依赖可重装） */
    }
  }
  return shared
}

/** 读取 .worktreeinclude（字面路径，一行一个；# 注释与空行忽略；拒绝绝对路径与 ..），复制到新 worktree */
export function applyWorktreeInclude(repoRoot: string, ws: string): string[] {
  const copied: string[] = []
  const file = path.join(repoRoot, '.worktreeinclude')
  let text = ''
  try {
    if (!fs.existsSync(file)) return copied
    text = fs.readFileSync(file, 'utf-8')
  } catch (_e) {
    return copied
  }
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    // 仅支持字面路径：含通配符/否定语法的行跳过
    if (/[*?[\]!]/.test(line)) continue
    if (path.isAbsolute(line) || /^[a-zA-Z]:[\\/]/.test(line)) continue
    const rel = line.replace(/\\/g, '/').replace(/^\.\//, '')
    if (!rel || rel === '.git' || rel.startsWith('.git/')) continue
    if (rel.split('/').includes('..')) continue
    const src = path.join(repoRoot, rel)
    const dest = path.join(ws, rel)
    try {
      if (!fs.existsSync(src) || fs.existsSync(dest)) continue
      fs.mkdirSync(path.dirname(dest), { recursive: true })
      if (fs.statSync(src).isDirectory()) {
        fs.cpSync(src, dest, { recursive: true })
      } else {
        fs.copyFileSync(src, dest)
      }
      copied.push(rel)
    } catch (_e) {
      /* 单个文件复制失败继续处理其余 */
    }
  }
  return copied
}

/** 非 git 工作区：复制一份独立目录（排除依赖/缓存/构建产物） */
function copyWorkspaceForChild(
  parentWorkspace: string,
  parentId: string,
  childId: string
): string {
  const base = path.join(getWorktreesDir(), safeShort(parentId))
  fs.mkdirSync(base, { recursive: true })
  let ws = path.join(base, safeShort(childId))
  if (fs.existsSync(ws)) ws = `${ws}-${Date.now().toString(36).slice(-4)}`
  fs.cpSync(parentWorkspace, ws, {
    recursive: true,
    filter: (src) => {
      const rel = path.relative(parentWorkspace, src)
      if (!rel) return true
      const top = rel.split(path.sep)[0]
      return !COPY_EXCLUDE_DIRS.has(top)
    },
  })
  return ws
}

/**
 * 为子任务创建隔离工作区：
 * - 父工作区是 git 仓库 → 在 ~/.moe-agent/worktrees/<parent>/<child> 建 git worktree（独立分支 moe/<child>），
 *   记录 base ref，共享 node_modules/.cache，复制 .worktreeinclude 列出的 gitignored 文件
 * - 非 git 工作区（或 worktree 创建失败）→ 复制独立目录副本（mode=copy，排除依赖/缓存）
 * - 复制也失败 → 回退共享父工作区（isolated=false，附 warning）
 */
export function createSubtaskWorkspace(
  parentWorkspace: string | undefined,
  parentId: string,
  childId: string,
  opts: { baseRef?: string } = {}
): SubtaskWorkspace {
  if (!parentWorkspace) return { workspace: '', isolated: false, mode: 'shared' }
  const isGit = fs.existsSync(path.join(parentWorkspace, '.git'))
  let worktreeError = ''
  if (isGit) {
    try {
      const baseRef = resolveGitBase(parentWorkspace, opts.baseRef)
      const base = path.join(getWorktreesDir(), safeShort(parentId))
      fs.mkdirSync(base, { recursive: true })
      const ws = path.join(base, safeShort(childId))
      const branch = `moe/${safeShort(childId)}`
      execFileSync('git', ['-C', parentWorkspace, 'worktree', 'add', '-b', branch, ws, baseRef], {
        stdio: 'pipe',
        timeout: 30000,
        env: cleanGitEnv(),
      })
      const shared = shareDepsIntoWorktree(parentWorkspace, ws)
      const copied = applyWorktreeInclude(parentWorkspace, ws)
      return {
        workspace: ws,
        isolated: true,
        branch,
        mode: 'worktree',
        baseRef,
        shared,
        copied,
      }
    } catch (e) {
      worktreeError = (e as Error).message || String(e)
      /* 仓库无提交/权限等 → 尝试独立副本 */
    }
  }
  try {
    const ws = copyWorkspaceForChild(parentWorkspace, parentId, childId)
    return {
      workspace: ws,
      isolated: true,
      mode: 'copy',
      warning: worktreeError ? `worktree 创建失败，已改为独立副本：${worktreeError}` : undefined,
    }
  } catch (e) {
    return {
      workspace: parentWorkspace,
      isolated: false,
      mode: 'shared',
      warning: `无法创建独立工作区，回退共享父目录（注意与其他子任务冲突）：${(e as Error).message}`,
    }
  }
}

export interface RemoveWorkspaceResult {
  ok: boolean
  /** 删除失败时工作区仍保留，可重试 */
  kept?: boolean
  mode?: string
  error?: string
}

/** git worktree remove 只删除受控内容：清理被忽略的共享链接与 .worktreeinclude 复制文件留下的目录 */
function cleanupWorktreeLeftovers(m: Mission): void {
  const ws = m.workspace || ''
  if (!ws) return
  let shared: string[] = []
  try {
    const raw = m.notepad?.worktree_shared || ''
    if (raw) shared = JSON.parse(raw) as string[]
  } catch (_e) {
    shared = []
  }
  for (const name of shared) {
    const dest = path.join(ws, name)
    try {
      const st = fs.lstatSync(dest)
      if (!st.isSymbolicLink()) continue
      // Windows junction 用 rmdir 只移除链接本身；POSIX 符号链接用 unlink
      if (process.platform === 'win32') fs.rmdirSync(dest)
      else fs.unlinkSync(dest)
    } catch (_e) {
      /* 忽略：单个链接清理失败不影响 worktree 已移除 */
    }
  }
  try {
    if (fs.existsSync(ws)) fs.rmSync(ws, { recursive: true, force: true })
  } catch (_e) {
    /* 忽略：git 已移除 worktree 记录，残留目录不影响仓库 */
  }
}

/**
 * 清理子任务的独立工作区（worktree / copy）。
 * git worktree remove 失败（有未提交改动等）时保留工作区并记录事件，返回可重试的错误，不强制删除。
 */
export function removeSubtaskWorkspace(m: Mission): RemoveWorkspaceResult {
  const ws = m.workspace || ''
  const mode = m.notepad?.worktree_mode || ''
  if (!ws || (mode !== 'worktree' && mode !== 'copy')) {
    return { ok: false, kept: false, error: '该任务没有可清理的独立工作区' }
  }
  let error = ''
  if (mode === 'worktree') {
    const repo = m.notepad?.worktree_repo || ''
    try {
      if (!repo) throw new Error('缺少父仓库路径（notepad.worktree_repo）')
      execFileSync('git', ['-C', repo, 'worktree', 'remove', ws], {
        stdio: 'pipe',
        timeout: 30000,
        env: cleanGitEnv(),
      })
      cleanupWorktreeLeftovers(m)
    } catch (e) {
      error = (e as Error).message || String(e)
    }
  } else {
    try {
      fs.rmSync(ws, { recursive: true, force: true })
    } catch (e) {
      error = (e as Error).message || String(e)
    }
  }
  if (error) {
    appendEvent(m.id, { type: 'workspace', action: 'remove_failed', workspace: ws, mode, error: error.slice(0, 300) })
    return { ok: false, kept: true, mode, error }
  }
  m.notepad = { ...m.notepad, worktree_removed_at: new Date().toISOString() }
  saveMission(m)
  appendEvent(m.id, { type: 'workspace', action: 'removed', workspace: ws, mode })
  return { ok: true, mode }
}

export function listChildMissions(parentId: string): Mission[] {
  return listMissions().filter((m) => m.parentId === parentId)
}

const PENDING_STATUSES: MissionStatus[] = ['active', 'running', 'waiting']

/** 父任务尚未落定的子任务（仍在运行/排队/等待） */
export function pendingChildren(parentId: string): Mission[] {
  return listChildMissions(parentId).filter((c) => PENDING_STATUSES.includes(c.status))
}

/** 子任务结果摘要（注入父任务下一轮提示 + notepad）：优先结构化回执，其次最近回复 */
export function formatChildrenSummary(children: Mission[]): string {
  if (!children.length) return ''
  return children
    .map((c) => {
      const rep = c.report
      const reply = ((rep ? rep.summary : c.lastReply) || '').replace(/\s+/g, ' ').slice(0, 300)
      const ws = c.workspace ? ` · 工作区 ${c.workspace}` : ''
      const branch = c.notepad?.worktree_branch ? ` · 分支 ${c.notepad.worktree_branch}` : ''
      const outcome = rep ? ` · 回执 ${rep.outcome}` : ''
      const files = rep?.files?.length ? ` · 文件 ${rep.files.slice(0, 6).join(', ')}` : ''
      const ask = c.ask && !c.ask.answeredAt ? ` · 待回答：${c.ask.question.slice(0, 120)}` : ''
      const gates = openDecisionGates(c).length ? ` · 待裁决 ${openDecisionGates(c).length}` : ''
      return `- [${c.status}] ${c.title}（${c.id}）${outcome}${ws}${branch}${reply ? ` · 结果：${reply}` : ''}${files}${ask}${gates}`
    })
    .join('\n')
}

/**
 * 子任务落定 / 提问 / 决策门待裁决后调用：若父任务在等待则唤醒父任务。
 * - reason=ask/gate：即使其他子任务还在跑也立即唤醒父任务处理（回答提问 / 裁决决策门）
 * - reason=settled（默认）：所有子任务都不再 pending 才唤醒汇总
 * 返回是否唤醒。
 */
export function maybeWakeParent(
  child: Mission,
  opts: { reason?: 'settled' | 'ask' | 'gate' } = {}
): boolean {
  if (!child.parentId) return false
  const parent = loadMission(child.parentId)
  if (!parent) return false
  if (parent.status !== 'waiting') return false
  const children = listChildMissions(parent.id)
  if (!children.length) return false
  const freshChild = children.find((c) => c.id === child.id) || child
  const hasAsk = hasPendingAsk(freshChild)
  const hasGate = openDecisionGates(freshChild).length > 0
  const reason = opts.reason || (hasAsk ? 'ask' : hasGate ? 'gate' : 'settled')
  if (reason === 'settled' && children.some((c) => PENDING_STATUSES.includes(c.status))) {
    return false
  }
  if (reason === 'ask' && !hasAsk && !children.some((c) => hasPendingAsk(c))) return false
  if (reason === 'gate' && !hasGate && !children.some((c) => openDecisionGates(c).length > 0)) return false
  parent.status = 'active'
  parent.pausedReason = undefined
  parent.nextRunAt = new Date().toISOString()
  parent.notepad = {
    ...parent.notepad,
    children_summary: formatChildrenSummary(children).slice(0, 8000),
  }
  saveMission(parent)
  const reasonText =
    reason === 'ask'
      ? `子任务提问，唤醒父任务回答（${children.length} 个子 Agent）`
      : reason === 'gate'
        ? `子任务有决策门待裁决，唤醒父任务（${children.length} 个子 Agent）`
        : `子任务完成，唤醒汇总（${children.length} 个子 Agent）`
  appendEvent(parent.id, { type: 'status', status: 'active', reason: reasonText })
  return true
}
