// Webhook 出站网关：企微/钉钉/飞书群机器人 + ntfy + 通用 JSON。
// 按 URL 自动识别平台并适配 payload；多个目标并发发送，失败互不影响。
import { loadConfig } from '../store/config'
import type { GatewayMessage, MessageGateway } from './types'

const TIMEOUT_MS = 10_000

export type WebhookPlatform = 'wecom' | 'dingtalk' | 'feishu' | 'ntfy' | 'generic'

/** 按 URL 识别群机器人平台 */
export function detectPlatform(url: string): WebhookPlatform {
  const u = url.toLowerCase()
  if (u.includes('qyapi.weixin.qq.com')) return 'wecom'
  if (u.includes('oapi.dingtalk.com')) return 'dingtalk'
  if (u.includes('open.feishu.cn') || u.includes('open.larksuite.com')) return 'feishu'
  if (u.includes('ntfy.') || u.includes('/ntfy/')) return 'ntfy'
  return 'generic'
}

/** 生成平台适配的请求体 */
export function buildPayload(platform: WebhookPlatform, msg: GatewayMessage): {
  headers: Record<string, string>
  body: string
} {
  const content = msg.text
  switch (platform) {
    case 'wecom':
      return {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ msgtype: 'text', text: { content } }),
      }
    case 'dingtalk':
      return {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ msgtype: 'text', text: { content } }),
      }
    case 'feishu':
      return {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ msg_type: 'text', content: { text: content } }),
      }
    case 'ntfy':
      return {
        headers: { 'Content-Type': 'text/plain; charset=utf-8', Title: 'MOE Agent' },
        body: content,
      }
    default:
      return {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source: 'moe-mission',
          text: content,
          ...(msg.meta || {}),
        }),
      }
  }
}

/** 从配置读取 webhook 目标列表：missionWebhookUrl（单个）或 missionWebhooks（数组） */
export function getWebhookTargets(): string[] {
  const cfg = loadConfig() as { missionWebhookUrl?: string; missionWebhooks?: unknown }
  const out: string[] = []
  if (process.env.MOE_MISSION_WEBHOOK) out.push(process.env.MOE_MISSION_WEBHOOK)
  if (typeof cfg.missionWebhookUrl === 'string' && cfg.missionWebhookUrl.trim()) {
    out.push(cfg.missionWebhookUrl.trim())
  }
  if (Array.isArray(cfg.missionWebhooks)) {
    for (const v of cfg.missionWebhooks) if (typeof v === 'string' && v.trim()) out.push(v.trim())
  }
  return [...new Set(out)]
}

export function createWebhookGateway(url: string): MessageGateway {
  const platform = detectPlatform(url)
  return {
    name: `webhook:${platform}`,
    async send(msg: GatewayMessage): Promise<boolean> {
      try {
        const { headers, body } = buildPayload(platform, msg)
        const resp = await fetch(url, {
          method: 'POST',
          headers,
          body,
          signal: AbortSignal.timeout(TIMEOUT_MS),
        })
        return resp.ok
      } catch (_e) {
        return false
      }
    },
  }
}

/** 广播到所有配置的目标，返回成功数 */
export async function broadcastWebhook(msg: GatewayMessage): Promise<number> {
  const targets = getWebhookTargets()
  if (!targets.length) return 0
  const results = await Promise.all(targets.map((url) => createWebhookGateway(url).send(msg)))
  return results.filter(Boolean).length
}
