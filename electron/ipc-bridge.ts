// IPC 桥接：named pipe 客户端 + 协议 v2 帧解析 + 请求/流关联 + 指数退避重连
// 运行在 Electron 主进程（CommonJS），import 编译后的 backend/protocol.js
// 通过 TypeScript Project References 引用 backend 的 .d.ts 类型，避免把 backend 源码拉进 electron 编译
import net from 'net'
import { randomUUID } from 'crypto'
import { encode, decodeFrame, call, response, streamStart, streamCancel } from '../backend/protocol'
import type { ProtocolMessage } from '../backend/protocol'

// ===== 类型 =====

interface CallResult {
  status: number
  data: unknown
  error: string | null
}

interface StreamCallbacks {
  onEvent?: (evt: unknown) => void
  onEnd?: (err: string | null) => void
  onError?: (e: Error) => void
}

interface ChatStreamBody {
  message: string
  session_id: string
  config: Record<string, unknown>
}

interface IpcBridge {
  connect: (path: string) => Promise<void>
  close: () => void
  isReady: () => boolean
  waitForReady: (timeoutMs?: number) => Promise<void>
  onReady: (cb: (v: boolean) => void) => () => void
  onDisconnect: (cb: () => void) => () => void
  call: (
    method: string,
    path: string,
    query: Record<string, string>,
    body: unknown
  ) => Promise<CallResult>
  chatStreamStart: (id: string, body: ChatStreamBody, cbs: StreamCallbacks) => void
  chatStreamCancel: (id: string) => void
  setCallHandler: (
    h: ((method: string, body: unknown) => Promise<{ status: number; data: unknown; error: string | null }>) | null
  ) => void
}

// ===== 状态 =====

let socket: net.Socket | null = null
let pipePath: string | null = null
let buffer = Buffer.alloc(0)
let ready = false
let connecting = false
let reconnectAttempts = 0
let reconnectTimer: ReturnType<typeof setTimeout> | null = null
let manualClose = false

// 请求/响应关联：id → { resolve, reject, timer }
const pending = new Map<
  string,
  {
    resolve: (r: CallResult) => void
    reject: (e: Error) => void
    timer: ReturnType<typeof setTimeout>
  }
>()
// 流式订阅：id → { onEvent, onEnd, onError }
const streams = new Map<string, StreamCallbacks>()
// ready 等待者
const readyWaiters: Array<() => void> = []
// 状态变更监听
const readyListeners = new Set<(v: boolean) => void>()
const disconnectListeners = new Set<() => void>()

// 反向请求处理器：daemon 发来的 call（如 browser_* 工具请求执行网页 JS）。由 main.ts 注册。
let callHandler:
  | ((method: string, body: unknown) => Promise<{ status: number; data: unknown; error: string | null }>)
  | null = null

function setCallHandler(
  h: ((method: string, body: unknown) => Promise<{ status: number; data: unknown; error: string | null }>) | null
): void {
  callHandler = h
}

const REQUEST_TIMEOUT_MS = 30000

// ===== 内部：连接管理 =====

function setReady(v: boolean): void {
  const changed = ready !== v
  ready = v
  if (changed) {
    for (const cb of readyListeners) {
      try {
        cb(v)
      } catch (_e) {
        /* 忽略监听器错误 */
      }
    }
  }
  if (v) {
    // 唤醒等待者
    while (readyWaiters.length) {
      const r = readyWaiters.shift()
      if (r) r()
    }
  }
}

function notifyDisconnect(): void {
  for (const cb of disconnectListeners) {
    try {
      cb()
    } catch (_e) {
      /* 忽略 */
    }
  }
}

function failAllPending(error: Error): void {
  for (const [, entry] of pending) {
    clearTimeout(entry.timer)
    entry.reject(error)
  }
  pending.clear()
  // 流式：通知 onError + onEnd
  for (const [, s] of streams) {
    try {
      s.onError?.(error)
    } catch (_e) {
      /* 忽略 */
    }
    try {
      s.onEnd?.(error.message || String(error))
    } catch (_e) {
      /* 忽略 */
    }
  }
  streams.clear()
}

function scheduleReconnect(): void {
  if (manualClose) return
  if (reconnectTimer) return
  reconnectAttempts += 1
  // 指数退避：1s, 2s, 4s, ... 上限 15s
  const delay = Math.min(1000 * Math.pow(2, reconnectAttempts - 1), 15000)
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null
    if (pipePath) {
      connect(pipePath).catch(() => {
        /* connect 内部已调度重连 */
      })
    }
  }, delay)
}

function handleFrame(message: ProtocolMessage): void {
  if (message.type === 'ready') {
    reconnectAttempts = 0
    setReady(true)
    return
  }
  if (message.type === 'call') {
    // 反向请求：daemon 请求主进程执行网页 JS（browser_* 工具）。异步执行后回 response 帧。
    const send = (r: { status: number; data: unknown; error: string | null }) => {
      if (socket && !socket.destroyed) {
        socket.write(encode(response(message.id, r.status, r.data, r.error)))
      }
    }
    const handler = callHandler
    if (!handler) {
      send({ status: 500, data: null, error: '未注册 call 处理器' })
      return
    }
    Promise.resolve()
      .then(() => handler(message.method, message.body))
      .then((r) => send(r))
      .catch((e) => send({ status: 500, data: null, error: String((e as Error).message || e) }))
    return
  }
  if (message.type === 'response') {
    const entry = pending.get(message.id)
    if (entry) {
      pending.delete(message.id)
      clearTimeout(entry.timer)
      entry.resolve({ status: message.status, data: message.data, error: message.error })
    }
    return
  }
  if (message.type === 'event') {
    const s = streams.get(message.id)
    if (s) {
      try {
        s.onEvent?.(message.event)
      } catch (_e) {
        /* 忽略回调错误 */
      }
    }
    return
  }
  if (message.type === 'stream:end') {
    const s = streams.get(message.id)
    if (s) {
      streams.delete(message.id)
      try {
        s.onEnd?.(message.error)
      } catch (_e) {
        /* 忽略 */
      }
    }
    return
  }
  // 其他类型（stream:cancel 等回执）忽略
}

function attachSocket(sock: net.Socket): void {
  socket = sock
  buffer = Buffer.alloc(0)

  sock.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk])
    while (true) {
      let result: ReturnType<typeof decodeFrame>
      try {
        result = decodeFrame(buffer)
      } catch (e) {
        // CBOR 解码失败：致命，关闭连接
        console.error('[ipc-bridge] frame decode error:', e)
        sock.destroy()
        return
      }
      if ('need' in result) break
      buffer = buffer.subarray(result.consumed)
      try {
        handleFrame(result.message)
      } catch (e) {
        console.error('[ipc-bridge] handleFrame error:', e)
      }
    }
  })

  sock.on('error', () => {
    // socket 错误静默：close 会处理重连
  })

  sock.on('close', () => {
    socket = null
    setReady(false)
    notifyDisconnect()
    failAllPending(new Error('pipe closed'))
    if (!manualClose) {
      scheduleReconnect()
    }
  })
}

function connect(path: string): Promise<void> {
  pipePath = path
  manualClose = false
  if (connecting) return Promise.resolve()
  if (socket && ready) return Promise.resolve()
  connecting = true
  return new Promise<void>((resolve) => {
    const sock = net.connect(path)
    let settled = false
    const onConnect = () => {
      if (settled) return
      settled = true
      connecting = false
      attachSocket(sock)
      // 等待 daemon 发 ready（不在此 resolve 阻塞，connect 成功即返回）
      resolve()
    }
    const onError = (_err: Error) => {
      if (settled) return
      settled = true
      connecting = false
      sock.destroy()
      // 连接失败：调度重连
      resolve()
      if (!manualClose) scheduleReconnect()
    }
    sock.once('connect', onConnect)
    sock.once('error', onError)
  })
}

// ===== 对外 API =====

function isReady(): boolean {
  return ready
}

function waitForReady(timeoutMs = 10000): Promise<void> {
  if (ready) return Promise.resolve()
  return new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | null = null
    const done = () => {
      if (timer) clearTimeout(timer)
      resolve()
    }
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        const idx = readyWaiters.indexOf(done)
        if (idx >= 0) readyWaiters.splice(idx, 1)
        reject(new Error('waitForReady timeout'))
      }, timeoutMs)
    }
    readyWaiters.push(done)
  })
}

function onReady(cb: (v: boolean) => void): () => void {
  readyListeners.add(cb)
  return () => readyListeners.delete(cb)
}

function onDisconnect(cb: () => void): () => void {
  disconnectListeners.add(cb)
  return () => disconnectListeners.delete(cb)
}

/**
 * 非流式请求：发送 call，等待 response
 */
function call_(
  method: string,
  path: string,
  query: Record<string, string>,
  body: unknown
): Promise<CallResult> {
  const sock = socket
  if (!sock || sock.destroyed) {
    return Promise.reject(new Error('pipe not connected'))
  }
  const id = randomUUID()
  const msg = call(id, method, path, query, body)
  return new Promise<CallResult>((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error(`request timeout: ${method} ${path}`))
    }, REQUEST_TIMEOUT_MS)
    pending.set(id, { resolve, reject, timer })
    try {
      sock.write(encode(msg))
    } catch (e) {
      pending.delete(id)
      clearTimeout(timer)
      reject(e instanceof Error ? e : new Error(String(e)))
    }
  })
}

/**
 * 启动流式聊天：发送 stream:start
 */
function chatStreamStart(id: string, body: ChatStreamBody, cbs: StreamCallbacks): void {
  streams.set(id, cbs)
  const sock = socket
  if (!sock || sock.destroyed) {
    streams.delete(id)
    const err = new Error('pipe not connected')
    cbs.onError?.(err)
    return
  }
  try {
    sock.write(encode(streamStart(id, body)))
  } catch (e) {
    streams.delete(id)
    cbs.onError?.(e instanceof Error ? e : new Error(String(e)))
  }
}

function chatStreamCancel(id: string): void {
  const sock = socket
  if (!sock || sock.destroyed) return
  // 软取消：daemon 在 for await 中检查 cancelled 标志
  try {
    sock.write(encode(streamCancel(id)))
  } catch (_e) {
    /* 忽略 */
  }
  streams.delete(id)
}

/** 主动关闭连接（进程退出时调用） */
function closeBridge(): void {
  manualClose = true
  if (reconnectTimer) {
    clearTimeout(reconnectTimer)
    reconnectTimer = null
  }
  if (socket) {
    socket.destroy()
    socket = null
  }
  setReady(false)
  failAllPending(new Error('bridge closed'))
}

export default {
  connect,
  close: closeBridge,
  isReady,
  waitForReady,
  onReady,
  onDisconnect,
  call: call_,
  chatStreamStart,
  chatStreamCancel,
  setCallHandler,
} satisfies IpcBridge
