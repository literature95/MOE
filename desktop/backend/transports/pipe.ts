// named pipe 传输层：net.Server + CBOR 帧解析 + 协议 v2 分发
import net from 'net'
import type { Socket } from 'net'
import { randomUUID } from 'crypto'
import { dispatch } from '../router'
import { streamChat } from '../chat'
import { buildChatConfig } from '../chat-config'
import { streamWork } from '../work'
import type { WorkRunBody } from '../work'
import {
  encode,
  decodeFrame,
  ready,
  response,
  event,
  streamEnd,
  call as callMsg,
} from '../protocol'
import type { ProtocolMessage } from '../protocol'
import { listenWithOwnership } from './endpoint-ownership'

interface StreamContext {
  cancelled: boolean
  controller: AbortController
  config?: import('../chat').ChatConfig
}

// 反向通道：daemon → 主进程的 请求/响应 关联（browser_* 工具经此让主进程 executeJavaScript）
let activeSocket: Socket | null = null
const outgoing = new Map<
  string,
  { resolve: (r: { status: number; data: unknown; error: string | null }) => void; timer: ReturnType<typeof setTimeout> }
>()

/**
 * 向主进程发起一次请求（如执行网页 JS），等待主进程回 response。
 * 未连接主进程（HTTP 模式）时返回错误。
 */
function callMain(
  method: string,
  path: string,
  body: unknown,
  timeoutMs = 20000
): Promise<{ status: number; data: unknown; error: string | null }> {
  const sock = activeSocket
  if (!sock || sock.destroyed) {
    return Promise.reject(new Error('不是 Electron 模式（未连接主进程），网页操作不可用'))
  }
  const id = randomUUID()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      outgoing.delete(id)
      reject(new Error(`browser call timeout: ${method} ${path}`))
    }, timeoutMs)
    outgoing.set(id, { resolve, timer })
    try {
      sock.write(encode(callMsg(id, method, path, {}, body)))
    } catch (e) {
      clearTimeout(timer)
      outgoing.delete(id)
      reject(e instanceof Error ? e : new Error(String(e)))
    }
  })
}

function startPipeTransport(pipePath: string): net.Server {
  const server = net.createServer((socket: Socket) => {
    activeSocket = socket
    let buffer = Buffer.alloc(0)
    const streams = new Map<string, StreamContext>()

    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk])
      // 循环提取完整帧
      while (true) {
        const result = decodeFrame(buffer)
        if ('need' in result) break
        buffer = buffer.subarray(result.consumed)
        handleMessage(socket, result.message, streams).catch((e) => {
          console.error('[pipe] handleMessage error:', e)
        })
      }
    })

    socket.on('error', () => {
      // socket 错误静默处理（客户端断开等）
    })

    socket.on('close', () => {
      if (activeSocket === socket) activeSocket = null
      // 标记所有进行中的流为已取消
      for (const ctx of streams.values()) {
        ctx.cancelled = true
      }
      streams.clear()
      // 挂起的所有反向请求失败
      for (const [, entry] of outgoing) {
        clearTimeout(entry.timer)
        entry.resolve({ status: 0, data: null, error: '主进程连接已断开' })
      }
      outgoing.clear()
    })

    // 连接建立后发送 ready
    socket.write(encode(ready()))
  })

  server.on('error', (e: Error) => {
    console.error(`[pipe] listen error on ${pipePath}: ${e.message}`)
    process.exit(1)
  })
  // 端点所有权（P2-7）：POSIX 文件系统套接字用私有名绑定 + link/探活/rename 原子接管；
  // Windows 命名管道由 OS 保证独占，直接监听。
  void listenWithOwnership(server, pipePath)
    .then((r) => {
      if (!r.ok) {
        console.error(`[pipe] 无法接管端点 ${pipePath}: ${r.reason || 'unknown'}`)
        process.exit(1)
      }
      console.log(`[pipe] listening on ${pipePath} (${r.mode})`)
    })
    .catch((e) => {
      console.error(`[pipe] listen failed on ${pipePath}: ${(e as Error).message}`)
      process.exit(1)
    })
  return server
}

async function handleMessage(
  socket: Socket,
  msg: ProtocolMessage,
  streams: Map<string, StreamContext>
): Promise<void> {
  if (msg.type === 'response') {
    // 主进程回 daemon 的反向请求结果
    const entry = outgoing.get(msg.id)
    if (entry) {
      clearTimeout(entry.timer)
      outgoing.delete(msg.id)
      entry.resolve({ status: msg.status, data: msg.data, error: msg.error })
    }
    return
  }
  if (msg.type === 'call') {
    try {
      const r = await dispatch({
        method: msg.method,
        path: msg.path,
        query: msg.query,
        body: msg.body,
      })
      socket.write(encode(response(msg.id, r.status, r.data, null)))
    } catch (e) {
      socket.write(
        encode(response(msg.id, 500, null, String((e as Error).message || e)))
      )
    }
  } else if (msg.type === 'stream:start') {
    // §8.3 IPC 链路：stream:cancel → abort（含进行中的 LLM 请求）
    const ctx: StreamContext = { cancelled: false, controller: new AbortController() }
    streams.set(msg.id, ctx)
    const isWork = msg.body.work === true
    let stream: AsyncGenerator<unknown>
    if (isWork) {
      // 工作模式流：独立工具循环，不写会话历史、不支持插话
      stream = streamWork(msg.body as unknown as WorkRunBody, ctx.controller.signal)
    } else {
      // P2-1 保存 config：stream:steer 经 config.__steerChat 转发（生成器启动后回填）
      const pipeChatConfig = buildChatConfig(
        (msg.body.config || {}) as Record<string, unknown>
      )
      ctx.config = pipeChatConfig
      stream = streamChat(
        String(msg.body.message || ''),
        String(msg.body.session_id || ''),
        pipeChatConfig,
        ctx.controller.signal
      )
    }
    // 异步推送流式事件，不阻塞 handleMessage
    ;(async () => {
      try {
        for await (const evt of stream) {
          if (ctx.cancelled) break
          if (socket.destroyed) break
          socket.write(encode(event(msg.id, evt as Record<string, unknown>)))
        }
      } catch (e) {
        if (!socket.destroyed) {
          socket.write(
            encode(
              event(msg.id, {
                type: 'error',
                message: String((e as Error).message || e),
              })
            )
          )
        }
      } finally {
        if (!socket.destroyed) {
          socket.write(encode(streamEnd(msg.id, null)))
        }
        streams.delete(msg.id)
      }
    })()
  } else if (msg.type === 'stream:cancel') {
    const ctx = streams.get(msg.id)
    if (ctx) {
      ctx.cancelled = true
      ctx.controller.abort()
    }
  } else if (msg.type === 'stream:steer') {
    // P2-1 IPC 链路插话：转发给该流的 config.__steerChat（生成器启动后回填）
    const ctx = streams.get(msg.id)
    if (ctx?.config) {
      const steerFn = (ctx.config as import('../chat').ChatConfig & { __steerChat?: (t: string) => boolean })
        .__steerChat
      if (steerFn) steerFn(msg.text)
    }
  }
}

export { startPipeTransport, callMain }
