// 任务维护调度器（P2-6）：定时执行记忆整理（memory upkeep）与只读巡检（look around）。
// daemon 启动即运行，不依赖聊天/窗口；间隔可用 MOE_MISSION_MAINTENANCE_MS 调整（默认 1 小时）。
import { runDueMemoryUpkeep } from './memory'
import { runDueLookAround } from './lookaround'

const DEFAULT_INTERVAL_MS = 3_600_000

let timer: NodeJS.Timeout | null = null
let running = false

export function getMaintenanceIntervalMs(): number {
  const raw = Number(process.env.MOE_MISSION_MAINTENANCE_MS)
  return Number.isFinite(raw) && raw >= 1000 ? Math.floor(raw) : DEFAULT_INTERVAL_MS
}

export interface MaintenanceResult {
  upkeep: string[]
  lookaround: string[]
}

/** 扫描一轮维护任务：先整理记忆，再做只读巡检（两者都失败不影响另一个） */
export async function runDueMaintenance(now: Date = new Date()): Promise<MaintenanceResult> {
  const out: MaintenanceResult = { upkeep: [], lookaround: [] }
  if (running) return out
  running = true
  try {
    try {
      out.upkeep = await runDueMemoryUpkeep(now)
    } catch (e) {
      console.warn('[mission] memory upkeep failed:', (e as Error).message)
    }
    try {
      out.lookaround = await runDueLookAround(now)
    } catch (e) {
      console.warn('[mission] look around failed:', (e as Error).message)
    }
  } finally {
    running = false
  }
  return out
}

export function startMissionMaintenance(): NodeJS.Timeout {
  if (timer) return timer
  timer = setInterval(() => {
    void runDueMaintenance().catch((e) =>
      console.warn('[mission] maintenance tick error:', (e as Error).message)
    )
  }, getMaintenanceIntervalMs())
  // 启动 2 分钟后先扫一次（错过的整理/巡检可补跑一次）
  setTimeout(() => {
    void runDueMaintenance().catch(() => {})
  }, 120_000).unref?.()
  console.log(`[mission] maintenance scheduler started (tick ${getMaintenanceIntervalMs()}ms)`)
  return timer
}

export function stopMissionMaintenance(): void {
  if (timer) {
    clearInterval(timer)
    timer = null
  }
}
