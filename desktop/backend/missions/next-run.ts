// 下一次运行时间计算：once / interval / cron / self-paced（退避由 runner 调整 selfPaceMs）
import { cronMatches } from '../tools/cron'
import { DEFAULT_SELF_PACE_MAX_MS, DEFAULT_SELF_PACE_MIN_MS, type Mission } from './types'

/** 从 from 之后找下一个匹配 5 段 cron 的分钟（最多向后找 366 天） */
export function nextCronAfter(cron: string, from: Date): Date | null {
  const d = new Date(from.getTime())
  d.setSeconds(0, 0)
  d.setMinutes(d.getMinutes() + 1)
  const limit = 366 * 24 * 60
  for (let i = 0; i < limit; i++) {
    if (cronMatches(cron, d)) return new Date(d.getTime())
    d.setMinutes(d.getMinutes() + 1)
  }
  return null
}

/**
 * 计算下一次运行时间（ISO 字符串）；无下一次返回 undefined。
 * - once：目标式任务，continue 立即续跑（now）
 * - interval：now + everyMs
 * - cron：下一个匹配分钟
 * - self-paced：now + 当前步调（selfPaceMs ?? minIntervalMs）
 */
export function computeNextRun(mission: Mission, now: Date): string | undefined {
  const s = mission.schedule
  switch (s.kind) {
    case 'once':
      return now.toISOString()
    case 'interval':
      return new Date(now.getTime() + Math.max(1000, s.everyMs ?? 3_600_000)).toISOString()
    case 'cron': {
      const next = nextCronAfter(s.cron || '0 9 * * *', now)
      return next ? next.toISOString() : undefined
    }
    case 'self-paced': {
      const min = s.minIntervalMs ?? DEFAULT_SELF_PACE_MIN_MS
      const max = s.maxIntervalMs ?? DEFAULT_SELF_PACE_MAX_MS
      const pace = Math.min(max, Math.max(min, mission.selfPaceMs ?? min))
      return new Date(now.getTime() + pace).toISOString()
    }
    default:
      return now.toISOString()
  }
}

/** 首次激活时的运行时间：once 可带 at；其他立即或按计划 */
export function initialNextRun(mission: Mission, now: Date): string | undefined {
  const s = mission.schedule
  if (s.kind === 'once') {
    if (s.at) {
      const t = new Date(s.at)
      if (!Number.isNaN(t.getTime()) && t.getTime() > now.getTime()) return t.toISOString()
    }
    return now.toISOString()
  }
  return now.toISOString()
}
