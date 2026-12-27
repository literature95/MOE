// Harness 复盘：每轮跑完把「选了哪个 profile / 检查器表现如何 / 成败」落盘，
// 供后续按经验调整 profile 选型与检查器配置（harness2 的可改进 harness 思路）。
// 数据位置：~/.moe/harness/usage.jsonl（append-only，与任务记忆分离）
import fs from 'fs'
import os from 'os'
import path from 'path'

export interface HarnessUsageRecord {
  at: string
  missionId: string
  /** 选用的 profile id */
  profile: string
  turn: number
  /** 本轮确定性检查结果 */
  checks: { id: string; ok: boolean; severity: string }[]
  /** 硬性检查是否全部通过 */
  checksOk: boolean
  /** 本轮工具调用次数 */
  tools: number
  /** 模型停止原因 */
  stop: string
  /** 最终判定 */
  verdict: string
  /** 判定理由（截断） */
  reason: string
}

export interface HarnessUsageSummary {
  profile: string
  runs: number
  passRate: number
  avgTurns: number
  /** 各检查器失败次数（按失败率排序） */
  failingChecks: { id: string; failed: number; total: number }[]
}

function usageDir(): string {
  const override = process.env.MOE_HARNESS_DIR
  if (override) return override
  return path.join(os.homedir(), '.moe', 'harness')
}

function usageFile(): string {
  return path.join(usageDir(), 'usage.jsonl')
}

/** 追加一条复盘记录（失败不影响主流程） */
export function appendHarnessUsage(record: HarnessUsageRecord): void {
  try {
    fs.mkdirSync(usageDir(), { recursive: true })
    fs.appendFileSync(usageFile(), JSON.stringify(record) + '\n', 'utf-8')
  } catch (e) {
    console.warn('[harness-usage] append failed:', (e as Error).message)
  }
}

/** 读取最近的复盘记录 */
export function readHarnessUsage(limit = 200): HarnessUsageRecord[] {
  try {
    const file = usageFile()
    if (!fs.existsSync(file)) return []
    const lines = fs.readFileSync(file, 'utf-8').split('\n').filter((l) => l.trim())
    const out: HarnessUsageRecord[] = []
    for (const line of lines.slice(-limit)) {
      try {
        out.push(JSON.parse(line) as HarnessUsageRecord)
      } catch {
        /* 跳过坏行 */
      }
    }
    return out
  } catch {
    return []
  }
}

/** 按 profile 汇总复盘结果：哪类任务在哪个检查器上反复失败 */
export function summarizeHarnessUsage(records = readHarnessUsage()): HarnessUsageSummary[] {
  const byProfile = new Map<string, HarnessUsageRecord[]>()
  for (const r of records) {
    const list = byProfile.get(r.profile) || []
    list.push(r)
    byProfile.set(r.profile, list)
  }
  const out: HarnessUsageSummary[] = []
  for (const [profile, list] of byProfile) {
    const passed = list.filter((r) => r.checksOk).length
    const checkStat = new Map<string, { failed: number; total: number }>()
    for (const r of list) {
      for (const c of r.checks || []) {
        const s = checkStat.get(c.id) || { failed: 0, total: 0 }
        s.total += 1
        if (!c.ok) s.failed += 1
        checkStat.set(c.id, s)
      }
    }
    out.push({
      profile,
      runs: list.length,
      passRate: list.length ? Math.round((passed / list.length) * 100) : 0,
      avgTurns: list.length ? Math.round((list.reduce((a, r) => a + (r.turn || 0), 0) / list.length) * 10) / 10 : 0,
      failingChecks: [...checkStat.entries()]
        .map(([id, s]) => ({ id, failed: s.failed, total: s.total }))
        .filter((x) => x.failed > 0)
        .sort((a, b) => b.failed / Math.max(1, b.total) - a.failed / Math.max(1, a.total)),
    })
  }
  return out.sort((a, b) => b.runs - a.runs)
}

/** 一行式复盘摘要（可注入提示词或前端展示） */
export function formatHarnessUsageSummary(): string {
  const sums = summarizeHarnessUsage()
  if (!sums.length) return ''
  return sums
    .map(
      (s) =>
        `· ${s.profile}：${s.runs} 轮，判定通过率 ${s.passRate}%，平均 ${s.avgTurns} 轮/次` +
        (s.failingChecks.length ? `；高频未通过：${s.failingChecks.map((f) => `${f.id}(${f.failed}/${f.total})`).join('、')}` : '')
    )
    .join('\n')
}
