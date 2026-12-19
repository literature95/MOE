// cron 工具集 + 调度器（阶段 3）：cron_create/cron_list/cron_delete
// 5 段 cron（分 时 日 月 周）；job 持久化 ~/.moe-agent/cron.json；
// 调度器每分钟扫描，到期 → executor(prompt)（由 chat.ts 注入，无执行器时跳过）
import fs from 'fs'
import os from 'os'
import path from 'path'
import { randomUUID } from 'crypto'
import type { ToolDef } from './workspace'

export interface CronJob {
  id: string
  cron: string
  prompt: string
  recurring: boolean
  durable: boolean
  lastRunAt: string | null
  createdAt: string
}

const DEFAULT_STORE = path.join(os.homedir(), '.moe-agent', 'cron.json')
const SCAN_INTERVAL_MS = 60_000

// ===== 5 段 cron 匹配 =====

export function fieldMatch(field: string, value: number): boolean {
  if (field === '*' || field === '?') return true
  return field.split(',').some((part) => {
    const [range, stepRaw] = part.split('/')
    const step = stepRaw ? Number(stepRaw) : 1
    let lo: number
    let hi: number
    if (range === '*') {
      lo = 0
      hi = 59
    } else if (range.includes('-')) {
      const [a, b] = range.split('-').map(Number)
      lo = a
      hi = b
    } else {
      lo = Number(range)
      hi = lo
    }
    if (Number.isNaN(lo) || Number.isNaN(hi) || value < lo || value > hi) return false
    return step === 1 || (value - lo) % step === 0
  })
}

export function cronMatches(cron: string, d: Date): boolean {
  const parts = cron.trim().split(/\s+/)
  if (parts.length !== 5) return false
  const [min, hour, dom, mon, dow] = parts
  return (
    fieldMatch(min, d.getMinutes()) &&
    fieldMatch(hour, d.getHours()) &&
    fieldMatch(dom, d.getDate()) &&
    fieldMatch(mon, d.getMonth() + 1) &&
    fieldMatch(dow, d.getDay())
  )
}

// ===== 存储 =====

export class CronStore {
  constructor(private storePath: string = DEFAULT_STORE) {}

  load(): CronJob[] {
    try {
      const raw = JSON.parse(fs.readFileSync(this.storePath, 'utf-8'))
      return Array.isArray(raw) ? raw : []
    } catch (_e) {
      return []
    }
  }

  save(jobs: CronJob[]): void {
    fs.mkdirSync(path.dirname(this.storePath), { recursive: true })
    fs.writeFileSync(this.storePath, JSON.stringify(jobs, null, 2), 'utf-8')
  }

  get(id: string): CronJob | undefined {
    return this.load().find((j) => j.id === id)
  }

  upsert(job: CronJob): void {
    const jobs = this.load()
    const idx = jobs.findIndex((j) => j.id === job.id)
    if (idx >= 0) jobs[idx] = job
    else jobs.push(job)
    this.save(jobs)
  }

  remove(id: string): boolean {
    const jobs = this.load()
    const next = jobs.filter((j) => j.id !== id)
    if (next.length === jobs.length) return false
    this.save(next)
    return true
  }
}

// ===== 执行器注入（chat.ts 每轮装配时注册；无执行器时到期跳过）=====

let cronExecutor: ((job: CronJob) => void) | null = null
let activeStore: CronStore = new CronStore()

export function setCronExecutor(cb: ((job: CronJob) => void) | null): void {
  cronExecutor = cb
}

/** 到期扫描（调度器与测试共用）：返回本次触发的 job 列表 */
export function scanDueJobs(now = new Date()): CronJob[] {
  const due: CronJob[] = []
  for (const job of activeStore.load()) {
    if (job.cron === '@once') {
      if (!job.lastRunAt) due.push(job)
      continue
    }
    if (cronMatches(job.cron, now)) {
      const last = job.lastRunAt ? new Date(job.lastRunAt) : null
      // 同一分钟内只触发一次（分钟粒度）
      const sameMinute =
        last &&
        last.getFullYear() === now.getFullYear() &&
        last.getMonth() === now.getMonth() &&
        last.getDate() === now.getDate() &&
        last.getHours() === now.getHours() &&
        last.getMinutes() === now.getMinutes()
      if (!sameMinute) due.push(job)
    }
  }
  for (const job of due) {
    job.lastRunAt = now.toISOString()
    activeStore.upsert(job)
    if (cronExecutor) cronExecutor(job)
    else if (!job.durable) console.warn(`[cron] job ${job.id} due but no executor; skipped`)
  }
  return due
}

export function startCronScheduler(): NodeJS.Timeout {
  return setInterval(() => {
    try {
      scanDueJobs()
    } catch (e) {
      console.warn('[cron] scan error:', (e as Error).message)
    }
  }, SCAN_INTERVAL_MS)
}

// ===== 工具 =====

export function createCronTools(store?: CronStore): ToolDef[] {
  const s = store ?? new CronStore()
  if (store) activeStore = store

  const cronCreate: ToolDef = {
    name: 'cron_create',
    description:
      '创建定时任务:5 段 cron(分 时 日 月 周, 如 "0 9 * * 1" 每周一 9 点；"*/5 * * * *" 每 5 分钟)。到期执行 prompt。默认需用户批准。',
    parameters: {
      type: 'object',
      properties: {
        cron: { type: 'string', description: '5 段 cron 表达式,或 @once(仅一次)' },
        prompt: { type: 'string', description: '到期执行的指令文本' },
        recurring: { type: 'boolean', description: '循环任务(默认 true)', default: true },
        durable: { type: 'boolean', description: '执行器缺失时是否保留下次再跑(默认 false=跳过)', default: false },
      },
      required: ['cron', 'prompt'],
    },
    category: 'task',
    truncate: 'none',
    invoke(args) {
      const cron = String(args.cron || '').trim()
      const prompt = String(args.prompt || '').trim()
      if (!cron || !prompt) throw new Error('cron and prompt are required')
      if (cron !== '@once' && !cronMatches(cron, new Date(2000, 0, 1, 0, 0, 0))) {
        // 语法校验：任取一分钟能解析通过即可
        const parts = cron.split(/\s+/)
        if (parts.length !== 5) throw new Error(`invalid cron (need 5 fields): ${cron}`)
      }
      const job: CronJob = {
        id: `cron-${randomUUID().slice(0, 8)}`,
        cron,
        prompt,
        recurring: args.recurring !== false,
        durable: args.durable === true,
        lastRunAt: null,
        createdAt: new Date().toISOString(),
      }
      s.upsert(job)
      return `[cron created] id=${job.id} cron="${job.cron}"\n(next match runs: ${job.prompt.slice(0, 80)})`
    },
  }

  const cronList: ToolDef = {
    name: 'cron_list',
    description: '列出定时任务。只读。',
    parameters: { type: 'object', properties: {} },
    category: 'task',
    planSafe: true,
    concurrent: true,
    truncate: 'head',
    invoke() {
      const jobs = s.load()
      if (!jobs.length) return '(no cron jobs)'
      return jobs
        .map((j) => `[${j.id}] "${j.cron}" last=${j.lastRunAt || 'never'} — ${j.prompt.slice(0, 60)}`)
        .join('\n')
    },
  }

  const cronDelete: ToolDef = {
    name: 'cron_delete',
    description: '删除定时任务。需用户批准。',
    parameters: {
      type: 'object',
      properties: {
        job_id: { type: 'string', description: '任务 id' },
      },
      required: ['job_id'],
    },
    category: 'task',
    truncate: 'none',
    invoke(args) {
      const id = String(args.job_id || '')
      if (!s.remove(id)) throw new Error(`cron job not found: ${id}`)
      return `[cron deleted] ${id}`
    },
  }

  return [cronCreate, cronList, cronDelete]
}
