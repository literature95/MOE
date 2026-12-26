// 任务调度器：daemon 启动即运行，不依赖聊天；按 nextRunAt 扫描到期任务并执行
// 支持 once / interval / cron / self-paced；并发上限默认 4（MOE_MISSION_MAX_CONCURRENT 可调）；同一任务不重入；错过只补跑一次
// 本地模型（llama.cpp / ollama / localhost）单实例推理：同一时刻只跑一个本地任务，避免 --parallel 1 互相排队；远端 API 仍可并发
import { listMissions, loadMission } from './store'
import { getInFlightMissionIds, runMissionTurn } from './runner'
import { isLocalLLM, resolveMissionLLM } from './llm'
import type { Mission } from './types'

const DEFAULT_TICK_MS = 5000
const DEFAULT_MAX_CONCURRENT = 4

let timer: NodeJS.Timeout | null = null
let ticking = false

/** 任务是否使用本地模型（本地模型串行执行） */
export function isLocalMission(m: Mission): boolean {
  return isLocalLLM(resolveMissionLLM(m))
}

export function getMissionTickMs(): number {
  const raw = Number(process.env.MOE_MISSION_TICK_MS)
  return Number.isFinite(raw) && raw >= 100 ? Math.floor(raw) : DEFAULT_TICK_MS
}

export function getMissionMaxConcurrent(): number {
  const raw = Number(process.env.MOE_MISSION_MAX_CONCURRENT)
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : DEFAULT_MAX_CONCURRENT
}

export function findDueMissions(now: Date = new Date()): Mission[] {
  return listMissions().filter((m) => {
    if (m.status !== 'active') return false
    if (!m.nextRunAt) return false
    const t = new Date(m.nextRunAt).getTime()
    return Number.isFinite(t) && t <= now.getTime()
  })
}

/**
 * 扫描一轮：执行到期任务。等待本轮执行完成（供测试与手动触发使用）；
 * 定时器回调里以 void 方式调用，inFlight 守卫避免重入。
 * 选择批次后立即释放 ticking，让下一 tick 可继续拾取其他到期任务（长耗时任务不阻塞并行子 Agent）。
 * 本地模型任务同一时刻最多一个在跑：已有本地任务在跑时跳过其他本地任务。
 */
export async function tickMissions(now: Date = new Date()): Promise<string[]> {
  if (ticking) return []
  ticking = true
  const started: string[] = []
  let batch: Mission[] = []
  try {
    const due = findDueMissions(now)
    if (!due.length) return []
    const inFlightIds = getInFlightMissionIds()
    const localBusy = inFlightIds.some((id) => {
      const m = loadMission(id)
      return m ? isLocalMission(m) : false
    })
    // 按 nextRunAt 升序，受并发上限约束（扣除已在跑的任务）
    due.sort((a, b) => String(a.nextRunAt).localeCompare(String(b.nextRunAt)))
    const capacity = Math.max(0, getMissionMaxConcurrent() - inFlightIds.length)
    const picked: Mission[] = []
    let localPicked = localBusy
    for (const m of due) {
      if (picked.length >= capacity) break
      if (isLocalMission(m)) {
        if (localPicked) continue
        localPicked = true
      }
      picked.push(m)
    }
    batch = picked
  } finally {
    ticking = false
  }
  if (!batch.length) return started
  await Promise.all(
    batch.map(async (m) => {
      started.push(m.id)
      try {
        await runMissionTurn(m.id, { source: 'scheduler' })
      } catch (e) {
        console.warn(`[mission] tick run failed ${m.id}:`, (e as Error).message)
      }
    })
  )
  return started
}

export function startMissionScheduler(): NodeJS.Timeout {
  if (timer) return timer
  timer = setInterval(() => {
    void tickMissions().catch((e) => console.warn('[mission] scheduler tick error:', (e as Error).message))
  }, getMissionTickMs())
  // 启动后立即扫一次（补跑错过的任务）
  setTimeout(() => {
    void tickMissions().catch(() => {})
  }, 500).unref?.()
  console.log(`[mission] scheduler started (tick ${getMissionTickMs()}ms)`)
  return timer
}

export function stopMissionScheduler(): void {
  if (timer) {
    clearInterval(timer)
    timer = null
  }
}
