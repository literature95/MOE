// Telegram 双向网关：Bot API 长轮询 getUpdates + 出站 sendMessage/sendDocument。
// 入站命令复用 router.dispatch（与 HTTP/Electron 同权），实现手机端 /goal /pause /resume /list /respond。
import { loadConfig } from '../store/config'
import { dispatch } from '../router'
import type { GatewayMessage, InboundMessage, MessageGateway } from './types'

const API_TIMEOUT_MS = 15_000
const POLL_TIMEOUT_S = 25

interface TelegramConfig {
  token: string
  chatId: string
  /** 默认把新任务指向这个工作区（可选） */
  workspace?: string
}

export function getTelegramConfig(): TelegramConfig | null {
  const cfg = loadConfig() as {
    telegramBotToken?: string
    telegramChatId?: string
    telegramWorkspace?: string
  }
  const token = process.env.MOE_TELEGRAM_TOKEN || cfg.telegramBotToken || ''
  const chatId = process.env.MOE_TELEGRAM_CHAT_ID || cfg.telegramChatId || ''
  if (!token || !chatId) return null
  return { token, chatId, workspace: cfg.telegramWorkspace }
}

function apiUrl(token: string, method: string): string {
  return `https://api.telegram.org/bot${token}/${method}`
}

async function callApi(token: string, method: string, body: Record<string, unknown>): Promise<unknown> {
  const resp = await fetch(apiUrl(token, method), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
  })
  const data = (await resp.json()) as { ok?: boolean; result?: unknown; description?: string }
  if (!data.ok) throw new Error(data.description || `telegram ${method} failed`)
  return data.result
}

/** 把通用消息渲染成 Telegram 文本（含可选交付物路径） */
function renderText(msg: GatewayMessage): string {
  let text = msg.text
  if (msg.attachments?.length) {
    text += '\n\n📎 ' + msg.attachments.map((a) => a.split(/[\\/]/).pop()).join('、')
  }
  if (text.length > 4000) text = text.slice(0, 3990) + '…'
  return text
}

/** 解析入站命令，返回给用户的回复文本 */
export async function handleCommand(
  text: string,
  cfg: TelegramConfig
): Promise<string> {
  const cmd = text.trim()
  const [head, ...rest] = cmd.split(/\s+/)
  const arg = rest.join(' ').trim()
  const call = async (method: string, path: string, body: unknown = {}) => {
    const r = await dispatch({ method, path, query: {}, body })
    return r.data as Record<string, unknown>
  }

  switch (head.toLowerCase()) {
    case '/help':
    case 'help':
      return [
        'MOE 专家任务指令：',
        '/list — 列出所有任务',
        '/goal <目标> — 新建自治任务',
        '/status <id> — 查看任务详情',
        '/pause <id> — 暂停',
        '/resume <id> — 继续',
        '/run <id> — 立即跑一轮',
        '/respond <id> <回答> — 回复待处理请求',
      ].join('\n')
    case '/list': {
      const d = await call('GET', '/api/missions')
      const ms = (d.missions || []) as Array<{ id: string; title: string; status: string; objective?: string }>
      if (!ms.length) return '还没有任务。用 /goal <目标> 建一个。'
      return ms
        .map((m) => `• ${m.id}\n  ${m.title} [${m.status}]\n  ${(m.objective || '').slice(0, 80)}`)
        .join('\n')
    }
    case '/goal': {
      if (!arg) return '用法：/goal <目标>，例：/goal 写一本百万收入的小说'
      const d = await call('POST', '/api/missions', {
        objective: arg,
        workspace: cfg.workspace || undefined,
        permission_tier: 'workspace',
      })
      if (d.ok === false) return `创建失败：${String(d.error || '')}`
      const m = d.mission as { id?: string; title?: string } | undefined
      return `已创建任务 ${m?.id || ''}：${m?.title || arg}。它会自动开始推进。`
    }
    case '/status': {
      if (!arg) return '用法：/status <任务id>'
      const d = await call('GET', `/api/missions/${encodeURIComponent(arg)}`)
      const m = d.mission as
        | { id: string; title: string; status: string; turnsUsed: number; lastReply?: string; objective?: string }
        | undefined
      if (!m) return '任务不存在'
      return `${m.title} [${m.status}]\n目标：${(m.objective || '').slice(0, 120)}\n已跑 ${m.turnsUsed} 轮\n最近报告：${(m.lastReply || '').slice(0, 200) || '（暂无）'}`
    }
    case '/pause':
    case '/resume':
    case '/run': {
      if (!arg) return `用法：${head} <任务id>`
      const action = head === '/run' ? 'run-now' : head.slice(1)
      const d = await call('POST', `/api/missions/${encodeURIComponent(arg)}/${action}`)
      return `${head} ${arg}：${d.ok === false ? String(d.error || '失败') : '已执行'}`
    }
    case '/respond': {
      const [id, ...answerParts] = rest
      const answer = answerParts.join(' ').trim()
      if (!id || !answer) return '用法：/respond <任务id> <回答>'
      const d = await call('POST', `/api/missions/${encodeURIComponent(id)}/respond`, { answer })
      return `/respond ${id}：${d.ok === false ? String(d.error || '失败') : '已回复，任务继续推进'}`
    }
    default:
      return `未识别指令「${head}」。发 /help 查看可用指令。`
  }
}

export function createTelegramGateway(cfg: TelegramConfig): MessageGateway {
  let stopped = false
  let offset = 0
  let handler: ((m: InboundMessage) => Promise<void>) | null = null

  const poll = async (): Promise<void> => {
    if (stopped) return
    try {
      const updates = (await callApi(cfg.token, 'getUpdates', {
        offset,
        timeout: POLL_TIMEOUT_S,
        allowed_updates: ['message'],
      })) as Array<{
        update_id: number
        message?: {
          message_id: number
          chat?: { id: number }
          from?: { id: number; username?: string }
          text?: string
          document?: { file_name?: string }
        }
      }>
      for (const u of updates || []) {
        offset = Math.max(offset, u.update_id + 1)
        const msg = u.message
        if (!msg) continue
        const chatId = String(msg.chat?.id ?? cfg.chatId)
        // 只接受配置的 chat（防陌生人控制）
        if (chatId !== String(cfg.chatId)) continue
        const text = msg.text || (msg.document ? `[文件] ${msg.document.file_name || ''}` : '')
        if (!text) continue
        const inbound: InboundMessage = {
          id: `tg-${u.update_id}`,
          from: String(msg.from?.username || msg.from?.id || chatId),
          text,
          reply: async (replyText: string) => {
            try {
              await callApi(cfg.token, 'sendMessage', {
                chat_id: chatId,
                text: replyText.slice(0, 4000),
              })
            } catch (_e) {
              /* 回复失败不影响主流程 */
            }
          },
        }
        if (handler) {
          try {
            await handler(inbound)
          } catch (e) {
            await inbound.reply(`处理失败：${(e as Error).message}`)
          }
        }
      }
    } catch (_e) {
      // 轮询失败稍后由下一次 setTimeout 重试
    }
    if (!stopped) setTimeout(() => void poll(), 1000)
  }

  return {
    name: 'telegram',
    async send(msg: GatewayMessage): Promise<boolean> {
      try {
        await callApi(cfg.token, 'sendMessage', {
          chat_id: cfg.chatId,
          text: renderText(msg),
        })
        return true
      } catch (_e) {
        return false
      }
    },
    onMessage(cb) {
      handler = cb
    },
    start() {
      stopped = false
      void poll()
    },
    stop() {
      stopped = true
    },
  }
}
