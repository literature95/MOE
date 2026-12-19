// 消息网关统一入口：装载出站 webhook + 入站 Telegram；任务通知广播到所有已装载网关。
import type { GatewayMessage, MessageGateway } from './types'
import { createWebhookGateway, getWebhookTargets } from './webhook'
import { createTelegramGateway, getTelegramConfig, handleCommand } from './telegram'

let gateways: MessageGateway[] = []

/** daemon 启动时调用：按配置装载网关 */
export function startGateways(): string[] {
  const loaded: MessageGateway[] = []
  for (const url of getWebhookTargets()) loaded.push(createWebhookGateway(url))
  const tgCfg = getTelegramConfig()
  if (tgCfg) {
    const tg = createTelegramGateway(tgCfg)
    tg.onMessage?.(async (m) => {
      const reply = await handleCommand(m.text, tgCfg)
      await m.reply(reply)
    })
    tg.start?.()
    loaded.push(tg)
  }
  gateways = loaded
  return loaded.map((g) => g.name)
}

export function stopGateways(): void {
  for (const g of gateways) g.stop?.()
  gateways = []
}

/**
 * 广播任务通知到入站类网关（Telegram 等）。
 * webhook 出站由 notifyMission 原逻辑处理（保持通用 JSON 格式向后兼容），这里不再重复发送。
 */
export async function broadcastGateway(msg: GatewayMessage): Promise<number> {
  const others = gateways.filter((g) => !g.name.startsWith('webhook:'))
  const results = await Promise.all(others.map((g) => g.send(msg).catch(() => false)))
  return results.filter(Boolean).length
}

export type { GatewayMessage, MessageGateway, InboundMessage } from './types'
