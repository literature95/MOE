// T2.1 记忆库工具：remember（写）/ forget（删）/ memories（列）——模型可主动调用持久记忆
import { addMemory, deleteMemory, listMemories } from '../store/memdir'
import type { ToolDef } from './workspace'

const rememberTool: ToolDef = {
  name: 'remember',
  description:
    '把一条重要信息持久写入记忆库（跨会话长期保存）。适合：用户偏好、项目关键决策、值得长期记住的事实。内容应当自包含（即使不看上下文也能理解）。',
  parameters: {
    type: 'object',
    properties: {
      title: { type: 'string', description: '记忆标题（简短，索引展示用）' },
      content: { type: 'string', description: '记忆内容全文（可多行）' },
      tags: { type: 'array', items: { type: 'string' }, description: '标签（便于检索，可选）' },
    },
    required: ['title', 'content'],
  },
  category: 'exec',
  invoke: async (args) => {
    const title = String(args.title || '').trim()
    const content = String(args.content || '').trim()
    if (!title || !content) return 'Error: 缺少 title 或 content'
    const tags = Array.isArray(args.tags) ? args.tags.map((t) => String(t).trim()).filter(Boolean) : []
    const filename = addMemory(title, content, tags)
    return `已保存到记忆库（${filename}，标题：${title}）`
  },
}

const forgetTool: ToolDef = {
  name: 'forget',
  description: '从记忆库删除一条记忆（按标题或文件名）。',
  parameters: {
    type: 'object',
    properties: {
      title: { type: 'string', description: '记忆标题或文件名（如 m3.md）' },
    },
    required: ['title'],
  },
  category: 'exec',
  invoke: async (args) => {
    const title = String(args.title || '').trim()
    if (!title) return 'Error: 缺少 title'
    return deleteMemory(title) ? `已删除记忆：${title}` : `未找到记忆：${title}`
  },
}

const memoriesTool: ToolDef = {
  name: 'memories',
  description: '列出记忆库索引（标题 | 标签 | 摘要 | 时间 | 文件名）。需要回忆长期信息时先调用此工具查看清单。',
  parameters: { type: 'object', properties: {} },
  category: 'search',
  planSafe: true,
  invoke: async () => listMemories(),
}

export const MEMDIR_TOOLS: ToolDef[] = [rememberTool, forgetTool, memoriesTool]
