// 六时钟延迟日志 + replay（参考 Freefall clock.py / freefall replay，适配 MoE 文本/文件 Agent）
// 每个 agent 迭代（inner loop 一轮）记一条 ActionTiming，六段毫秒数落本地 JSONL：
//   observation  上轮结果回填 → 本轮请求发出（steering / 压缩 / 预算裁剪）
//   transport    请求发出 → 响应头（fetch resolve）
//   inference    响应头 → 首 token（TTFT）
//   dispatch     首 token → 整段生成完成（含 tool_calls 解析）
//   app_response 权限决策 + 工具批执行
//   feedback     工具结果回填
// 日志只留本机 ~/.moe/timing/actions.jsonl，不含请求正文/密钥，默认最多保留 MAX_LINES 行。
import fs from 'fs'
import os from 'os'
import path from 'path'

export const CLOCKS = [
  'observation',
  'transport',
  'inference',
  'dispatch',
  'app_response',
  'feedback',
] as const
export type ClockName = (typeof CLOCKS)[number]

export const MAX_LINES = 2000

export interface ActionTiming {
  /** 会话/运行 id（用于分组；测试或单轮可为自定义） */
  session: string
  /** 本会话内递增的动作序号 */
  index: number
  /** 动作标签：工具名逗号连接，纯文本回复为 'reply' */
  action: string
  /** 模型名（便于按模型对比延迟） */
  model?: string
  /** 供应商 id */
  provider?: string
  /** 结果状态 */
  status: 'ok' | 'error' | 'aborted'
  /** 各时钟锚点（会话开始后的单调秒），用于派生毫秒 */
  marks: {
    obsStart?: number
    requestSent?: number
    headers?: number
    firstToken?: number
    streamEnd?: number
    toolEnd?: number
    feedback?: number
  }
  /** 墙钟时间（ISO，便于按时间筛选） */
  at: string
  /** 出错时的简短原因（不含敏感正文） */
  error?: string
}

/** 单调会话时钟（与 Freefall SessionClock 一致，避免系统时间跳变影响耗时） */
export class SessionClock {
  readonly t0Mono = Date.now()
  private wall0 = Date.now()
  now(): number {
    // Node 单进程内 Date.now 单调性足够；如需更高精度可用 performance.now()
    return (Date.now() - this.t0Mono) / 1000
  }
  wall(offsetSec: number): string {
    return new Date(this.wall0 + offsetSec * 1000).toISOString()
  }
}

export function ms(a: number | undefined, b: number | undefined): number | null {
  if (a === undefined || b === undefined) return null
  return Math.round((b - a) * 1000 * 10) / 10
}

/** 由锚点派生六段毫秒数（缺失段为 null） */
export function deriveClocks(marks: ActionTiming['marks']): Record<ClockName, number | null> {
  return {
    observation: ms(marks.obsStart, marks.requestSent),
    transport: ms(marks.requestSent, marks.headers),
    inference: ms(marks.headers, marks.firstToken),
    // 若首字/响应头未到达（连接失败/超时），dispatch 兜底从请求发出起算，便于定位卡在传输阶段
    dispatch: ms(marks.firstToken ?? marks.headers ?? marks.requestSent, marks.streamEnd),
    app_response: ms(marks.streamEnd, marks.toolEnd),
    feedback: ms(marks.toolEnd, marks.feedback),
  }
}

/** 一条记录的总耗时（首个锚点 → 最后一个锚点） */
export function totalMs(rec: ActionTiming): number {
  const vals = Object.values(rec.marks).filter((v): v is number => typeof v === 'number')
  return vals.length >= 2 ? Math.round((Math.max(...vals) - Math.min(...vals)) * 1000 * 10) / 10 : 0
}

export function getTimingPath(): string {
  return process.env.MOE_TIMING_PATH || path.join(os.homedir(), '.moe', 'timing', 'actions.jsonl')
}

/** 追加一条动作记录，超过 MAX_LINES 时裁剪旧行 */
export function appendTiming(rec: ActionTiming): string {
  const file = getTimingPath()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const line = JSON.stringify(rec)
  let lines: string[] = []
  if (fs.existsSync(file)) {
    lines = fs.readFileSync(file, 'utf-8').split('\n').filter(Boolean)
  }
  lines.push(line)
  if (lines.length > MAX_LINES) lines = lines.slice(-MAX_LINES)
  fs.writeFileSync(file, lines.join('\n') + '\n', 'utf-8')
  return file
}

/** 读取最近 limit 条动作（按写入顺序，损坏行跳过） */
export function readTimings(limit = MAX_LINES): ActionTiming[] {
  const file = getTimingPath()
  if (!fs.existsSync(file)) return []
  const out: ActionTiming[] = []
  for (const line of fs.readFileSync(file, 'utf-8').split('\n')) {
    if (!line.trim()) continue
    try {
      const rec = JSON.parse(line) as ActionTiming
      if (rec && rec.marks && typeof rec.index === 'number') out.push(rec)
    } catch {
      // 忽略半行/损坏行
    }
  }
  return out.slice(-limit)
}

export function clearTimings(): void {
  const file = getTimingPath()
  if (fs.existsSync(file)) fs.writeFileSync(file, '', 'utf-8')
}

/** 单次 agent 运行的采集器：维护序号与单调时钟，提供打点回调给 llm 层 */
export class TimingCollector {
  readonly clock = new SessionClock()
  readonly session: string
  private index = 0
  private cur: ActionTiming | null = null

  constructor(session = 'default') {
    this.session = session
  }

  /** 开始一个动作（一轮 inner 迭代） */
  begin(action: string, meta?: { model?: string; provider?: string }, obsStart?: number): void {
    this.cur = {
      session: this.session,
      index: this.index++,
      action,
      model: meta?.model,
      provider: meta?.provider,
      status: 'ok',
      marks: { obsStart: obsStart ?? this.clock.now() },
      at: this.clock.wall(this.clock.now()),
    }
  }

  /** 温和更新动作标签（工具名在工具批确定后才知道） */
  setAction(action: string): void {
    if (this.cur) this.cur.action = action
  }

  /** 记录当前锚点 */
  mark(stage: 'requestSent' | 'headers' | 'firstToken' | 'streamEnd' | 'toolEnd' | 'feedback'): void {
    if (this.cur) this.cur.marks[stage] = this.clock.now()
  }

  /** 收尾并记录到 JSONL，返回派生毫秒表 */
  finish(
    status: ActionTiming['status'] = 'ok',
    error?: string
  ): Record<ClockName, number | null> | null {
    if (!this.cur) return null
    this.cur.status = status
    if (error) this.cur.error = error.slice(0, 200)
    const clocks = deriveClocks(this.cur.marks)
    try {
      appendTiming(this.cur)
    } catch (e) {
      console.error('[timing] write failed:', (e as Error).message)
    }
    return clocks
  }

  /** 当前动作起点（供下一轮 observation 衔接） */
  get now(): number {
    return this.clock.now()
  }
}

// ===== replay 汇总 =====

function percentile(values: number[], p: number): number {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const i = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))
  return Math.round(sorted[i] * 10) / 10
}

export interface ReplayStats {
  count: number
  errors: number
  aborted: number
  /** 各阶段 p50 / p95（毫秒） */
  byClock: Record<ClockName, { p50: number; p95: number; max: number }>
  /** 按动作聚合：次数 + 平均总耗时 */
  byAction: Array<{ action: string; count: number; avgTotalMs: number }>
}

export function summarizeTimings(records: ActionTiming[]): ReplayStats {
  const byClock = {} as ReplayStats['byClock']
  for (const c of CLOCKS) {
    const vals = records
      .map((r) => deriveClocks(r.marks)[c])
      .filter((v): v is number => typeof v === 'number')
    byClock[c] = { p50: percentile(vals, 0.5), p95: percentile(vals, 0.95), max: Math.max(0, ...vals) }
  }
  const actionMap = new Map<string, { count: number; total: number }>()
  for (const r of records) {
    const cur = actionMap.get(r.action) || { count: 0, total: 0 }
    cur.count++
    cur.total += totalMs(r)
    actionMap.set(r.action, cur)
  }
  const byAction = [...actionMap.entries()]
    .map(([action, v]) => ({ action, count: v.count, avgTotalMs: Math.round((v.total / v.count) * 10) / 10 }))
    .sort((a, b) => b.avgTotalMs - a.avgTotalMs)
  return {
    count: records.length,
    errors: records.filter((r) => r.status === 'error').length,
    aborted: records.filter((r) => r.status === 'aborted').length,
    byClock,
    byAction,
  }
}

/** 生成 Freefall replay 风格的耗时表（最近 limit 条 + 汇总） */
export function formatReplay(records: ActionTiming[], limit = 30): string {
  if (!records.length) return '暂无延迟记录（运行一次对话后自动生成 ~/.moe/timing/actions.jsonl）'
  const rows = records.slice(-limit)
  const head = ['#', 'action', ...CLOCKS, 'total', 'status']
  const w = (i: number): number => (i === 1 ? 18 : i === 0 ? 4 : 12)
  const fmt = (cells: string[]): string => cells.map((s, i) => s.padEnd(w(i))).join(' ')
  const lines = [fmt(head), '-'.repeat(fmt(head).length)]
  for (const r of rows) {
    const c = deriveClocks(r.marks)
    lines.push(
      fmt([
        String(r.index),
        r.action.slice(0, 18),
        ...CLOCKS.map((k) => String(c[k] ?? '-')),
        String(totalMs(r)),
        r.status,
      ])
    )
  }
  const s = summarizeTimings(records)
  lines.push('', '各阶段 p50 / p95 / max (ms)：')
  for (const c of CLOCKS) {
    const v = s.byClock[c]
    lines.push(`  ${c.padEnd(14)} p50=${String(v.p50).padStart(7)}  p95=${String(v.p95).padStart(7)}  max=${v.max}`)
  }
  lines.push('', `共 ${s.count} 条动作，错误 ${s.errors}，中断 ${s.aborted}`)
  if (s.byAction.length) {
    lines.push('按动作平均总耗时 (ms)：')
    for (const a of s.byAction.slice(0, 10)) {
      lines.push(`  ${a.action.padEnd(18)} ${String(a.avgTotalMs).padStart(8)}  (${a.count} 次)`)
    }
  }
  return lines.join('\n')
}
