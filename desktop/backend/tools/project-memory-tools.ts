// 项目（工作区）层记忆工具：project_remember / project_recall / project_truth
// 与全局记忆（remember/forget/memories）分工：
//   remember/memories → 全局记忆库 ~/.moe/memdir（跨项目通用）
//   project_*        → 当前工作区的项目记忆 <workspace>/.moe（跟着项目走）
// 写入的一律是待审草稿，人工确认后才进入项目真相。
import { getWorkspace } from './workspace'
import type { ToolDef } from '../types'
import {
  buildProjectInjection,
  checkProjectDuplicate,
  listProjectNotes,
  projectMemoryStats,
  readProjectTruth,
  searchProjectMemory,
  writeProjectNote,
} from '../projects/project-memory'

function currentWorkspace(): string {
  return String(getWorkspace() || '').trim()
}

const projectRememberTool: ToolDef = {
  name: 'project_remember',
  description:
    '把一条属于「当前项目」的信息写入项目记忆（工作区 .moe/ 目录，跟着项目走，可入 git）。' +
    '适合：这个项目的技术栈约定、目录规范、已定下的决策、踩过的坑。' +
    '注意：写入的是待审草稿，需人工确认后才生效；一次性的临时信息不要写。',
  parameters: {
    type: 'object',
    properties: {
      title: { type: 'string', description: '标题（简短，唯一）' },
      content: { type: 'string', description: '内容全文（自包含，即使不看上下文也能理解）' },
      kind: {
        type: 'string',
        enum: ['fact', 'decision', 'preference', 'lesson', 'constraint', 'note'],
        description: '条目类型：decision/constraint 属于项目不变量，人工确认后会进入项目真相',
      },
      tags: { type: 'array', items: { type: 'string' }, description: '标签（便于检索，可选）' },
    },
    required: ['title', 'content'],
  },
  category: 'exec',
  invoke: async (args) => {
    const ws = currentWorkspace()
    if (!ws) return 'Error: 当前没有工作区，无法写入项目记忆'
    const title = String(args.title || '').trim()
    const content = String(args.content || '').trim()
    if (!title || !content) return 'Error: 缺少 title 或 content'
    const dup = checkProjectDuplicate(ws, title)
    if (dup.status !== 'unknown') {
      return `项目记忆已有相近条目（${dup.status}：${dup.match?.path || '同名'}），请勿重复写入`
    }
    const r = writeProjectNote(ws, {
      title,
      content,
      kind: (args.kind as never) || undefined,
      tags: Array.isArray(args.tags) ? (args.tags as unknown[]).map(String) : undefined,
      reviewRequired: true,
    })
    if (!r.ok) return `Error: ${r.error || '写入失败'}`
    return `已写入项目记忆草稿：${r.path}（待人工确认后生效）`
  },
}

const projectRecallTool: ToolDef = {
  name: 'project_recall',
  description:
    '检索当前工作区的项目记忆（约定 / 决策 / 事实 / 教训）。开工前先查一次，避免与项目既有规矩冲突。',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: '检索词（自然语言即可）' },
      limit: { type: 'number', description: '返回条数（默认 5）' },
    },
    required: ['query'],
  },
  category: 'search',
  planSafe: true,
  invoke: async (args) => {
    const ws = currentWorkspace()
    if (!ws) return 'Error: 当前没有工作区'
    const query = String(args.query || '').trim()
    if (!query) return 'Error: 缺少 query'
    const hits = searchProjectMemory(ws, query, Number(args.limit ?? 5) || 5)
    if (!hits.length) return `项目记忆中没有命中「${query}」的条目`
    return hits
      .map((h) => `### ${h.fm.title}（${h.kind}${h.fm.review_required ? '，待审' : ''}）\n${h.body}`)
      .join('\n\n')
  },
}

const projectTruthTool: ToolDef = {
  name: 'project_truth',
  description:
    '读取当前工作区的项目真相（已确认的不变量）与全部项目记忆清单。这是项目里最高优先级的约束来源。',
  parameters: { type: 'object', properties: {} },
  category: 'search',
  planSafe: true,
  invoke: async () => {
    const ws = currentWorkspace()
    if (!ws) return 'Error: 当前没有工作区'
    const truth = readProjectTruth(ws)
    const notes = listProjectNotes(ws)
    const stats = projectMemoryStats(ws)
    const parts: string[] = []
    parts.push(truth || '（暂无已确认的项目真相）')
    if (notes.length) {
      parts.push(
        `全部条目（${notes.length} 条，待审 ${stats.pending}）：\n` +
          notes
            .map((n) => `- ${n.fm.title}（${n.kind}${n.fm.review_required ? '，待审' : ''}）`)
            .join('\n')
      )
    }
    return parts.join('\n\n')
  },
}

export const PROJECT_MEMORY_TOOLS: ToolDef[] = [projectRememberTool, projectRecallTool, projectTruthTool]
