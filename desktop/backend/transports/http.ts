// HTTP 传输层：http.Server + JSON（standalone 开发模式用）
// 从 http-server.js 改造，非流式路由调 dispatch()，/api/chat 保留 SSE
import http from 'http'
import type { IncomingMessage, ServerResponse } from 'http'
import { URL } from 'url'
import { dispatch } from '../router'
import { streamChat } from '../chat'
import type { ChatConfig } from '../chat'
import { buildChatConfig } from '../chat-config'
import { streamWork } from '../work'
import type { WorkRunBody } from '../work'
import { resolveStatic } from '../web-static'

// P2-1 steer 流式插话：活跃 chat 会话注册表（sessionId → config，经 __steerChat 转发）
const activeChats = new Map<string, ChatConfig>()

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-moe-token',
}

/** 校验 HTTP 请求携带的 token（x-moe-token 头或 Authorization: Bearer）；未配置 token 时一律放行 */
export function isHttpRequestAuthorized(
  headers: Record<string, string | string[] | undefined>,
  token: string
): boolean {
  if (!token) return true
  const raw = headers['x-moe-token']
  const header = Array.isArray(raw) ? raw[0] || '' : raw || ''
  if (header === token) return true
  const authRaw = headers['authorization']
  const auth = Array.isArray(authRaw) ? authRaw[0] || '' : authRaw || ''
  if (/^bearer\s+/i.test(auth)) {
    return auth.replace(/^bearer\s+/i, '').trim() === token
  }
  return false
}

function json(res: ServerResponse, data: unknown, status = 200): void {
  const body = JSON.stringify(data)
  res.writeHead(status, {
    'Content-Type': 'application/json',
    // API 返回均为动态数据，禁用缓存避免浏览器复用旧响应
    // （曾因 /api/skills 修复后仍命中旧空数组缓存导致前端显示「暂无能力」）
    'Cache-Control': 'no-store',
    ...CORS_HEADERS,
  })
  res.end(body)
}

const MAX_BODY_SIZE = 10 * 1024 * 1024
const BODY_TIMEOUT_MS = 60000

class BodyTooLargeError extends Error {
  constructor() {
    super('request body too large')
  }
}

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let s = ''
    const timer = setTimeout(() => {
      req.destroy(new Error('request body timeout'))
    }, BODY_TIMEOUT_MS)
    req.on('data', (c) => {
      s += c
      if (s.length > MAX_BODY_SIZE) {
        clearTimeout(timer)
        req.destroy(new BodyTooLargeError())
        reject(new BodyTooLargeError())
      }
    })
    req.on('end', () => {
      clearTimeout(timer)
      try {
        resolve(s ? JSON.parse(s) : {})
      } catch (e) {
        reject(e)
      }
    })
    req.on('error', reject)
  })
}

function startHttpTransport(
  port = 8720,
  opts: { token?: string; host?: string } = {}
): http.Server {
  const token = opts.token || ''
  const host = opts.host || '127.0.0.1'
  const server = http.createServer(
    async (req: IncomingMessage, res: ServerResponse) => {
      const parsed = new URL(req.url || '/', `http://${req.headers.host}`)
      const p = parsed.pathname
      const method = req.method || 'GET'
      const q: Record<string, string> = {}
      parsed.searchParams.forEach((v, k) => {
        q[k] = v
      })

      // CORS 预检
      if (method === 'OPTIONS') {
        res.writeHead(204, CORS_HEADERS)
        res.end()
        return
      }

      // Web 面板静态托管：GET 且非 /api/ 路径由构建产物提供（手机/远程浏览器可访问）
      // 静态文件本身不含敏感数据，放行；同源 API 请求仍受下面的 token 鉴权保护
      if (method === 'GET' && !p.startsWith('/api/')) {
        const asset = resolveStatic(p)
        if (asset) {
          res.writeHead(asset.status, {
            'Content-Type': asset.contentType,
            ...(asset.cacheControl ? { 'Cache-Control': asset.cacheControl } : {}),
          })
          res.end(asset.body)
          return
        }
        // 构建产物不存在：给一个明确提示，避免返回 JSON 让前端白屏
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(
          '<!doctype html><meta charset="utf-8"><title>MOE Agent</title>' +
            '<div style="font-family:sans-serif;padding:40px;color:#71717a">' +
            '<h2>Web 面板未构建</h2><p>请在 desktop 目录运行 <code>npm run build</code> 生成 dist/ 后重启服务。</p></div>'
        )
        return
      }

      // token 鉴权：配置了 token（--token / MOE_HTTP_TOKEN）后，除健康检查外必须携带
      if (token && p !== '/api/health' && !isHttpRequestAuthorized(req.headers, token)) {
        json(res, { ok: false, error: 'unauthorized' }, 401)
        return
      }

      try {
        // chat SSE 流式（不进 dispatch）
        if (p === '/api/chat' && method === 'POST') {
          const body = (await readBody(req)) as {
            message: string
            session_id?: string
            config?: Record<string, unknown>
          }
          res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
            // 禁用反向代理缓冲（若部署在 nginx 等之后），确保 token 即刻下发
            'X-Accel-Buffering': 'no',
            ...CORS_HEADERS,
          })
          // 零延迟：立即冲刷响应头并禁用 Nagle，首个事件到达客户端不等批次合并
          res.flushHeaders()
          res.socket?.setNoDelay(true)
          // §8.3 HTTP 链路：客户端断开 → abort 循环（含进行中的 LLM 请求）
          const controller = new AbortController()
          res.on('close', () => {
            if (!res.writableEnded) controller.abort()
          })
          // P2-1 注册活跃会话（生成器启动后 config.__steerChat 由 streamChat 回填）
          const sid = body.session_id || ''
          const chatConfig = buildChatConfig(body.config || {})
          if (sid) activeChats.set(sid, chatConfig)
          try {
            for await (const evt of streamChat(
              body.message,
              sid,
              chatConfig,
              controller.signal
            )) {
              if (controller.signal.aborted) break
              res.write(`data: ${JSON.stringify(evt)}\n\n`)
            }
          } catch (e) {
            res.write(
              `data: ${JSON.stringify({ type: 'error', message: String((e as Error).message || e) })}\n\n`
            )
          } finally {
            if (sid) activeChats.delete(sid)
          }
          res.end()
          return
        }

        // 工作模式 SSE 流式（不进 dispatch）
        if (p === '/api/work/run' && method === 'POST') {
          const workBody = (await readBody(req)) as WorkRunBody
          res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
            ...CORS_HEADERS,
          })
          const controller = new AbortController()
          res.on('close', () => {
            if (!res.writableEnded) controller.abort()
          })
          try {
            for await (const evt of streamWork(workBody, controller.signal)) {
              if (controller.signal.aborted) break
              res.write(`data: ${JSON.stringify(evt)}\n\n`)
            }
          } catch (e) {
            res.write(
              `data: ${JSON.stringify({ type: 'error', message: String((e as Error).message || e) })}\n\n`
            )
          }
          res.end()
          return
        }

        // P2-1 插话端点：向正在流式生成的会话注入用户消息（采样中打断）
        if (p === '/api/steer' && method === 'POST') {
          const steerBody = (await readBody(req)) as { session_id?: string; text?: string }
          const cfg = steerBody.session_id ? activeChats.get(steerBody.session_id) : undefined
          const steerFn = (cfg as ChatConfig & { __steerChat?: (t: string) => boolean } | undefined)
            ?.__steerChat
          if (!steerFn) {
            json(res, { ok: false, error: 'no active chat for this session' }, 404)
            return
          }
          json(res, { ok: steerFn(String(steerBody.text || '')) })
          return
        }

        // 所有其他路由走 dispatch
        const body = ['POST', 'PUT', 'PATCH'].includes(method) ? await readBody(req) : null
        const r = await dispatch({ method, path: p, query: q, body, headers: req.headers })
        json(res, r.data, r.status)
      } catch (e) {
        const err = e as Error
        if (err instanceof BodyTooLargeError) {
          json(res, { error: 'request body too large (max 10MB)' }, 413)
        } else {
          json(res, { error: String(err.message || e) }, 500)
        }
      }
    }
  )

  server.listen(port, host)
  return server
}

export { startHttpTransport }
