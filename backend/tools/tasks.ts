// 任务系统（阶段 3）：task_create/get/list/update/stop
// 存储：~/.moe-agent/tasks.json（受限目录）；工具工厂支持注入 storePath（测试用临时目录）
import fs from 'fs'
import os from 'os'
import path from 'path'
import { randomUUID } from 'crypto'
import type { ToolDef } from './workspace'

export type TaskStatus = 'todo' | 'in_progress' | 'done' | 'cancelled'

export interface TaskRecord {
  id: string
  subject: string
  description?: string
  metadata?: Record<string, unknown>
  status: TaskStatus
  owner?: string
  blocks: string[]
  createdAt: string
  updatedAt: string
}

const DEFAULT_STORE = path.join(os.homedir(), '.moe-agent', 'tasks.json')

export class TaskStore {
  constructor(private storePath: string = DEFAULT_STORE) {}

  load(): TaskRecord[] {
    try {
      const raw = JSON.parse(fs.readFileSync(this.storePath, 'utf-8'))
      return Array.isArray(raw) ? raw : []
    } catch (_e) {
      return []
    }
  }

  save(tasks: TaskRecord[]): void {
    fs.mkdirSync(path.dirname(this.storePath), { recursive: true })
    fs.writeFileSync(this.storePath, JSON.stringify(tasks, null, 2), 'utf-8')
  }

  get(id: string): TaskRecord | undefined {
    return this.load().find((t) => t.id === id)
  }

  upsert(task: TaskRecord): void {
    const tasks = this.load()
    const idx = tasks.findIndex((t) => t.id === task.id)
    if (idx >= 0) tasks[idx] = task
    else tasks.push(task)
    this.save(tasks)
  }

  remove(id: string): boolean {
    const tasks = this.load()
    const next = tasks.filter((t) => t.id !== id)
    if (next.length === tasks.length) return false
    this.save(next)
    return true
  }
}

export function createTaskTools(store?: TaskStore): ToolDef[] {
  const s = store ?? new TaskStore()
  const now = (): string => new Date().toISOString()

  const taskCreate: ToolDef = {
    name: 'task_create',
    description: '创建任务(落盘受限目录)。返回 task_id。',
    parameters: {
      type: 'object',
      properties: {
        subject: { type: 'string', description: '任务主题' },
        description: { type: 'string', description: '任务详情(可选)' },
        metadata: {
          type: 'object',
          description: '附加元数据(可选,如 {url})',
        },
      },
      required: ['subject'],
    },
    category: 'task',
    truncate: 'none',
    invoke(args) {
      const subject = String(args.subject || '').trim()
      if (!subject) throw new Error('subject is required')
      const rec: TaskRecord = {
        id: randomUUID().slice(0, 8),
        subject,
        description: args.description ? String(args.description) : undefined,
        metadata: args.metadata && typeof args.metadata === 'object' ? (args.metadata as Record<string, unknown>) : undefined,
        status: 'todo',
        blocks: [],
        createdAt: now(),
        updatedAt: now(),
      }
      s.upsert(rec)
      return `[task created] id=${rec.id} status=todo\nsubject: ${rec.subject}`
    },
  }

  const taskGet: ToolDef = {
    name: 'task_get',
    description: '查看任务详情。只读。',
    parameters: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: '任务 id' },
      },
      required: ['task_id'],
    },
    category: 'task',
    planSafe: true,
    concurrent: true,
    truncate: 'head',
    invoke(args) {
      const id = String(args.task_id || '')
      const t = s.get(id)
      if (!t) return `task not found: ${id}`
      return JSON.stringify(t, null, 2)
    },
  }

  const taskList: ToolDef = {
    name: 'task_list',
    description: '列出任务,可按 status 过滤。只读。',
    parameters: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          enum: ['todo', 'in_progress', 'done', 'cancelled'],
          description: '按状态过滤(可选)',
        },
      },
    },
    category: 'task',
    planSafe: true,
    concurrent: true,
    truncate: 'head',
    invoke(args) {
      const status = args.status ? String(args.status) : undefined
      const tasks = s.load().filter((t) => !status || t.status === status)
      if (!tasks.length) return '(no tasks)' + (status ? ` with status ${status}` : '')
      return tasks
        .map((t) => `[${t.status}] ${t.id} — ${t.subject}`)
        .join('\n')
    },
  }

  const taskUpdate: ToolDef = {
    name: 'task_update',
    description: '更新任务:status/subject/description/addBlocks/owner。',
    parameters: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: '任务 id' },
        status: {
          type: 'string',
          enum: ['todo', 'in_progress', 'done', 'cancelled'],
          description: '新状态(可选)',
        },
        subject: { type: 'string', description: '新主题(可选)' },
        description: { type: 'string', description: '新描述(可选)' },
        addBlocks: {
          type: 'array',
          items: { type: 'string' },
          description: '追加阻塞任务 id 列表(可选)',
        },
        owner: { type: 'string', description: '负责人(可选)' },
      },
      required: ['task_id'],
    },
    category: 'task',
    truncate: 'none',
    invoke(args) {
      const id = String(args.task_id || '')
      const t = s.get(id)
      if (!t) throw new Error(`task not found: ${id}`)
      if (args.status) {
        const st = String(args.status)
        if (!['todo', 'in_progress', 'done', 'cancelled'].includes(st)) throw new Error(`invalid status: ${st}`)
        t.status = st as TaskStatus
      }
      if (args.subject !== undefined) t.subject = String(args.subject)
      if (args.description !== undefined) t.description = String(args.description)
      if (args.owner !== undefined) t.owner = String(args.owner)
      if (Array.isArray(args.addBlocks)) t.blocks.push(...args.addBlocks.map(String))
      t.updatedAt = now()
      s.upsert(t)
      return `[task updated] ${id} → ${t.status}`
    },
  }

  const taskStop: ToolDef = {
    name: 'task_stop',
    description: '停止任务(标记 cancelled)。需用户批准。',
    parameters: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: '任务 id' },
      },
      required: ['task_id'],
    },
    category: 'task',
    truncate: 'none',
    invoke(args) {
      const id = String(args.task_id || '')
      const t = s.get(id)
      if (!t) throw new Error(`task not found: ${id}`)
      t.status = 'cancelled'
      t.updatedAt = now()
      s.upsert(t)
      return `[task stopped] ${id} → cancelled`
    },
  }

  return [taskCreate, taskGet, taskList, taskUpdate, taskStop]
}
