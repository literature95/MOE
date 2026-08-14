// named pipe 传输层：net.Server + CBOR 帧解析 + 协议 v2 分发
import net from 'net'
import type { Socket } from 'net'
import { dispatch } from '../router'
import { streamChat } from '../chat'
import { buildChatConfig } from '../chat-config'
import {
  encode,
  decodeFrame,
  ready,
  response,
  event,
  streamEnd,
} from '../protocol'
import type { ProtocolMessage } from '../protocol'

interface StreamContext {
  cancelled: boolean
  controller: AbortController
}

function startPipeTransport(pipePath: string): net.Server {
  const server = net.createServer((socket: Socket) => {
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
      // 标记所有进行中的流为已取消
      for (const ctx of streams.values()) {
        ctx.cancelled = true
      }
      streams.clear()
    })

    // 连接建立后发送 ready
    socket.write(encode(ready()))
  })

  server.listen(pipePath)
  return server
}

async function handleMessage(
  socket: Socket,
  msg: ProtocolMessage,
  streams: Map<string, StreamContext>
): Promise<void> {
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
    // 异步推送流式事件，不阻塞 handleMessage
    ;(async () => {
      try {
        for await (const evt of streamChat(
          msg.body.message,
          msg.body.session_id || '',
          buildChatConfig(msg.body.config || {}),
          ctx.controller.signal
        )) {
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
  }
}

export { startPipeTransport }
