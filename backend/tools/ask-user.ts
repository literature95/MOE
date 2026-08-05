// ask_user 工具（阶段 3）：向用户提问（1-4 项），复用权限 wait/respond 机制（60s 超时回退）
// 无条件 allow：permissions.ts 的 SAFE_FILE_TOOLS/READONLY_TOOLS 显式包含
import { randomUUID } from 'crypto'
import { getPermissionManager } from '../permissions'
import type { ToolDef } from './workspace'

const MAX_QUESTIONS = 4

export const askUserTool: ToolDef = {
  name: 'ask_user',
  description:
    '向用户提问(1-4 项: question/header/options/multiSelect)。等待用户响应(60s 超时回退)。仅在确实需要用户决策时使用。',
  parameters: {
    type: 'object',
    properties: {
      questions: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            question: { type: 'string', description: '问题内容' },
            header: { type: 'string', description: '简短标题(≤30 字符)' },
            options: { type: 'array', items: { type: 'string' }, description: '选项(2-4 个)' },
            multiSelect: { type: 'boolean', description: '多选(默认 false)' },
          },
          required: ['question'],
        },
        description: '问题列表(1-4 项)',
      },
    },
    required: ['questions'],
  },
  category: 'system',
  truncate: 'none',
  async invoke(args) {
    const questions = Array.isArray(args.questions) ? args.questions : []
    if (questions.length === 0 || questions.length > MAX_QUESTIONS) {
      throw new Error(`questions must be 1-${MAX_QUESTIONS} items`)
    }
    for (const q of questions) {
      const obj = q as Record<string, unknown>
      if (!obj || typeof obj.question !== 'string' || !obj.question.trim()) {
        throw new Error('each question requires a non-empty question field')
      }
      if (Array.isArray(obj.options) && (obj.options.length < 2 || obj.options.length > 4)) {
        throw new Error('options must be 2-4 items')
      }
    }
    const mgr = getPermissionManager()
    const requestId = randomUUID()
    mgr.registerRequest(requestId, 'ask_user', args)
    mgr.broadcastRequest({
      requestId,
      toolCallId: requestId,
      toolName: 'ask_user',
      args,
      reason: 'ask_user tool: awaiting user input',
    })
    const resp = await mgr.wait(requestId)
    if (resp === 'allow') return '[user answered: approved]'
    if (resp === 'deny') return '[user answered: declined]'
    return '[ask_user timed out (60s); continuing without answer]'
  },
}
