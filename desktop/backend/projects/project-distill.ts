// 项目层蒸馏闭环：把一次任务经历里「属于这个项目」的部分沉淀进工作区记忆。
//
// 与专家层蒸馏（experts/okf-distill.ts）的分工：
//   专家层  沉淀「这类问题以后该怎么处理」——跨项目通用的方法与模式
//   项目层  沉淀「这个项目自己是什么规矩」——本项目的约定、决策、约束
//
// 事件驱动：只在里程碑通过 / 任务完成时运行，绝不每轮对话自动刷新。
// 写门同构：AI 产出的是待审草稿（review_required），人工确认后才进入 TRUTH。
import type { Mission } from '../missions/types'
import { listVaultNotes } from '../missions/memory-vault'
import {
  checkProjectDuplicate,
  ensureProjectVault,
  rebuildProjectIndex,
  appendProjectJournal,
  writeProjectNote,
  type ProjectNoteKind,
} from './project-memory'

export interface ProjectDistillCandidate {
  title: string
  body: string
  description: string
  kind: ProjectNoteKind
  tags: string[]
}

/**
 * 从任务轨迹中抽取「项目级」候选。
 * 判据：这条信息在离开这个任务之后，是否仍然对这个项目成立？
 *   - decision / constraint：项目定下来的规矩 → 进项目层
 *   - fact：项目自身的结构性事实（技术栈、目录约定、接口契约）→ 进项目层
 *   - lesson：这次踩的坑，若与本项目相关（提到项目路径/模块名）→ 进项目层
 *   - preference：只有与项目相关（提到项目内文件/模块）才进项目层
 */
export function collectProjectCandidates(mission: Mission): ProjectDistillCandidate[] {
  const out: ProjectDistillCandidate[] = []
  const vault = listVaultNotes(mission.id)
  const ws = String(mission.workspace || '')
  const wsTokens = ws
    ? ws
        .split(/[\\/]/)
        .filter((s) => s.length >= 2)
        .map((s) => s.toLowerCase())
    : []

  /** 判断一条内容是否与本项目相关（提到项目内路径/模块名） */
  const projectRelated = (text: string): boolean => {
    const low = text.toLowerCase()
    if (ws && low.includes(ws.toLowerCase())) return true
    return wsTokens.some((t) => low.includes(t))
  }

  for (const n of vault) {
    if (n.kind === 'journal') continue
    const body = n.body || ''
    const title = n.title || ''

    if (n.kind === 'decision') {
      // 决策天然是项目级的：这个项目定下来的规矩
      out.push({
        title,
        body,
        description: `项目决策 · ${mission.title || mission.objective.slice(0, 40)}`,
        kind: 'decision',
        tags: ['mission', n.kind, ...(n.tags || [])],
      })
      continue
    }
    if (n.kind === 'fact' || n.kind === 'lesson' || n.kind === 'preference') {
      // 其余类型只有提到本项目（路径或模块名）才算项目级
      if (projectRelated(`${title}\n${body}`)) {
        out.push({
          title,
          body,
          description: `项目${n.kind === 'fact' ? '事实' : n.kind === 'lesson' ? '教训' : '偏好'} · ${mission.title || mission.objective.slice(0, 40)}`,
          kind: n.kind,
          tags: ['mission', n.kind, ...(n.tags || [])],
        })
      }
    }
  }
  return out
}

export interface ProjectDistillResult {
  workspace: string
  written: string[]
  duplicates: Array<{ title: string; status: 'exists' | 'probable'; match?: string }>
  skipped: number
}

/**
 * 把任务经历蒸馏进项目层记忆。
 * 只写待审草稿（review_required），不自动进 TRUTH.md —— 项目真相必须人工确认。
 */
export function distillMissionToProject(mission: Mission): ProjectDistillResult {
  const workspace = String(mission.workspace || '').trim()
  if (!workspace) return { workspace: '', written: [], duplicates: [], skipped: 0 }
  const root = ensureProjectVault(workspace)
  if (!root) return { workspace, written: [], duplicates: [], skipped: 0 }

  const candidates = collectProjectCandidates(mission)
  const written: string[] = []
  const duplicates: ProjectDistillResult['duplicates'] = []
  let skipped = 0

  for (const c of candidates.slice(0, 12)) {
    const dup = checkProjectDuplicate(workspace, c.title)
    if (dup.status !== 'unknown') {
      duplicates.push({ title: c.title, status: dup.status, match: dup.match?.path })
      continue
    }
    const r = writeProjectNote(workspace, {
      title: c.title,
      content: c.body,
      kind: c.kind,
      description: c.description,
      tags: c.tags,
      reviewRequired: true,
    })
    if (r.ok && r.path) written.push(r.path)
    else skipped++
  }

  rebuildProjectIndex(workspace)
  appendProjectJournal(
    workspace,
    '任务蒸馏',
    `候选 ${candidates.length} 条，写入待审 ${written.length} 条，去重 ${duplicates.length} 条`
  )
  return { workspace, written, duplicates, skipped }
}
