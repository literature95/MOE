// 子 Agent 并行编排：把一个大目标拆成多个子任务（Mission），每个子任务在独立 git worktree 里并行推进；
// 子任务全部落定后唤醒父任务汇总。仿 Orca 的多 Agent 协作模式。
import { execFileSync } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { appendEvent, listMissions, loadMission, saveMission } from './store'
import type { Mission, MissionStatus } from './types'

export function getWorktreesDir(): string {
  return process.env.MOE_WORKTREES_DIR || path.join(os.homedir(), '.moe-agent', 'worktrees')
}

export interface SubtaskWorkspace {
  workspace: string
  isolated: boolean
  branch?: string
  mode: 'worktree' | 'shared'
}

function safeShort(id: string): string {
  return (
    id
      .replace(/^m-/, '')
      .replace(/[^a-zA-Z0-9_-]/g, '')
      .slice(0, 18) || 'task'
  )
}

/** 清掉 GIT_* 环境变量（git hook 里会注入 GIT_DIR/GIT_INDEX_FILE 等，导致子命令跑错仓库） */
function cleanGitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  for (const k of Object.keys(env)) {
    if (k.startsWith('GIT_')) delete env[k]
  }
  return env
}

/**
 * 为子任务创建隔离工作区：
 * - 父工作区是 git 仓库 → 在 ~/.moe-agent/worktrees/<parent>/<child> 建 git worktree（独立分支 moe/<child>）
 * - 非 git 仓库 / 创建失败 → 回退共享父工作区（isolated=false，提示父 Agent 注意冲突）
 */
export function createSubtaskWorkspace(
  parentWorkspace: string | undefined,
  parentId: string,
  childId: string
): SubtaskWorkspace {
  if (!parentWorkspace) return { workspace: '', isolated: false, mode: 'shared' }
  const isGit = fs.existsSync(path.join(parentWorkspace, '.git'))
  if (isGit) {
    try {
      const base = path.join(getWorktreesDir(), safeShort(parentId))
      fs.mkdirSync(base, { recursive: true })
      const ws = path.join(base, safeShort(childId))
      const branch = `moe/${safeShort(childId)}`
      execFileSync('git', ['-C', parentWorkspace, 'worktree', 'add', '-b', branch, ws, 'HEAD'], {
        stdio: 'pipe',
        timeout: 30000,
        env: cleanGitEnv(),
      })
      return { workspace: ws, isolated: true, branch, mode: 'worktree' }
    } catch (_e) {
      /* 仓库无提交/权限等 → 回退共享工作区 */
    }
  }
  return { workspace: parentWorkspace, isolated: false, mode: 'shared' }
}

export function listChildMissions(parentId: string): Mission[] {
  return listMissions().filter((m) => m.parentId === parentId)
}

const PENDING_STATUSES: MissionStatus[] = ['active', 'running', 'waiting']

/** 父任务尚未落定的子任务（仍在运行/排队/等待） */
export function pendingChildren(parentId: string): Mission[] {
  return listChildMissions(parentId).filter((c) => PENDING_STATUSES.includes(c.status))
}

/** 子任务结果摘要（注入父任务下一轮提示 + notepad） */
export function formatChildrenSummary(children: Mission[]): string {
  if (!children.length) return ''
  return children
    .map((c) => {
      const reply = (c.lastReply || '').replace(/\s+/g, ' ').slice(0, 300)
      const ws = c.workspace ? ` · 工作区 ${c.workspace}` : ''
      const branch = c.notepad?.worktree_branch ? ` · 分支 ${c.notepad.worktree_branch}` : ''
      return `- [${c.status}] ${c.title}（${c.id}）${ws}${branch}${reply ? ` · 结果：${reply}` : ''}`
    })
    .join('\n')
}

/**
 * 子任务落定后调用：若父任务在等待且所有子任务已不再运行，唤醒父任务进入汇总轮。
 * 返回是否唤醒。
 */
export function maybeWakeParent(child: Mission): boolean {
  if (!child.parentId) return false
  const parent = loadMission(child.parentId)
  if (!parent) return false
  if (parent.status !== 'waiting') return false
  const children = listChildMissions(parent.id)
  if (!children.length) return false
  if (children.some((c) => PENDING_STATUSES.includes(c.status))) return false
  parent.status = 'active'
  parent.pausedReason = undefined
  parent.nextRunAt = new Date().toISOString()
  parent.notepad = {
    ...parent.notepad,
    children_summary: formatChildrenSummary(children).slice(0, 8000),
  }
  saveMission(parent)
  appendEvent(parent.id, {
    type: 'status',
    status: 'active',
    reason: `子任务完成，唤醒汇总（${children.length} 个子 Agent）`,
  })
  return true
}
