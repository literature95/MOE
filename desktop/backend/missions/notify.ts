// 任务通知：事件流记录 + 可选 webhook 出站（通用 JSON；兼容企微/飞书/钉钉群机器人的自定义机器人网关）
// 配置：config.json 的 missionWebhookUrl 或环境变量 MOE_MISSION_WEBHOOK
import { loadConfig } from '../store/config'
import { appendEvent } from './store'
import type { Mission } from './types'

const NOTIFY_TIMEOUT_MS = 10_000

export interface MissionNotification {
  kind: 'done' | 'needs_user' | 'blocked' | 'paused' | 'run_done' | 'error'
  summary: string
  artifacts?: string[]
}

export function getWebhookUrl(): string {
  if (process.env.MOE_MISSION_WEBHOOK) return process.env.MOE_MISSION_WEBHOOK
  const cfg = loadConfig() as { missionWebhookUrl?: string }
  return typeof cfg.missionWebhookUrl === 'string' ? cfg.missionWebhookUrl.trim() : ''
}

/** 发送通知：先写事件流，再 POST webhook（失败只记事件，不抛） */
export async function notifyMission(mission: Mission, n: MissionNotification): Promise<void> {
  const at = new Date().toISOString()
  appendEvent(mission.id, {
    type: 'notify',
    kind: n.kind,
    summary: n.summary,
    artifacts: n.artifacts || mission.artifacts,
  })
  console.log(`[mission] ${mission.id} ${n.kind}: ${n.summary.slice(0, 200)}`)
  const url = getWebhookUrl()
  if (!url) return
  const payload = {
    source: 'moe-mission',
    kind: n.kind,
    mission_id: mission.id,
    title: mission.title,
    status: mission.status,
    objective: mission.objective,
    summary: n.summary,
    artifacts: n.artifacts || mission.artifacts,
    turns_used: mission.turnsUsed,
    at,
  }
  try {
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(NOTIFY_TIMEOUT_MS),
    })
    appendEvent(mission.id, { type: 'notify', kind: 'webhook', ok: resp.ok, status: resp.status })
  } catch (e) {
    appendEvent(mission.id, { type: 'notify', kind: 'webhook', ok: false, error: (e as Error).message })
  }
}
