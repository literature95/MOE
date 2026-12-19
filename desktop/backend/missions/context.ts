// 任务上下文：AsyncLocalStorage 传递「当前正在执行的 missionId」给工具层
// （mission_update / resource_request 等工具在 runTurn 内部被调用时读取）
import { AsyncLocalStorage } from 'async_hooks'

export interface MissionContext {
  missionId: string
}

const als = new AsyncLocalStorage<MissionContext>()

export function runWithMission<T>(missionId: string, fn: () => T): T {
  return als.run({ missionId }, fn)
}

export function getCurrentMissionId(): string | null {
  return als.getStore()?.missionId || null
}
