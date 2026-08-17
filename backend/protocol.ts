// 协议 v2：帧编解码 + CBOR 序列化 + 消息工厂
// 帧格式: [4-byte big-endian payload length][CBOR payload bytes]
import { encodeCbor } from './vendor/cbor/encoder'
import { decodeCbor } from './vendor/cbor/decoder'

// ===== 协议 v2 消息类型 =====

export type ProtocolMessage =
  | { v: 2; type: 'ready' }
  | {
      v: 2
      id: string
      type: 'call'
      method: string
      path: string
      query: Record<string, string>
      body: unknown
    }
  | {
      v: 2
      id: string
      type: 'response'
      status: number
      data: unknown
      error: string | null
    }
  | {
      v: 2
      id: string
      type: 'stream:start'
      body: { message: string; session_id: string; config: Record<string, unknown> }
    }
  | { v: 2; id: string; type: 'event'; event: Record<string, unknown> }
| { v: 2; id: string; type: 'stream:end'; error: string | null }
| { v: 2; id: string; type: 'stream:cancel' }
| { v: 2; id: string; type: 'stream:steer'; text: string }

// ===== 帧编解码 =====

function encode(msg: ProtocolMessage): Buffer {
  const payload = encodeCbor(msg)
  const frame = Buffer.allocUnsafe(4 + payload.byteLength)
  frame.writeUInt32BE(payload.byteLength, 0)
  frame.set(payload, 4)
  return frame
}

interface DecodeResult {
  message: ProtocolMessage
  consumed: number
}

function decodeFrame(buffer: Buffer): DecodeResult | { need: true } {
  // 需要至少 4 字节读长度
  if (buffer.byteLength < 4) return { need: true }
  const payloadLen = buffer.readUInt32BE(0)
  // 需要完整帧
  if (buffer.byteLength < 4 + payloadLen) return { need: true }
  const payload = buffer.subarray(4, 4 + payloadLen)
  const message = decodeCbor(payload) as ProtocolMessage
  return { message, consumed: 4 + payloadLen }
}

// ===== 消息工厂 =====

function ready(): ProtocolMessage {
  return { v: 2, type: 'ready' }
}

function call(
  id: string,
  method: string,
  path: string,
  query: Record<string, string>,
  body: unknown
): ProtocolMessage {
  return { v: 2, id, type: 'call', method, path, query, body }
}

function response(id: string, status: number, data: unknown, error: string | null): ProtocolMessage {
  return { v: 2, id, type: 'response', status, data, error }
}

function event(id: string, evt: Record<string, unknown>): ProtocolMessage {
  return { v: 2, id, type: 'event', event: evt }
}

function streamEnd(id: string, error: string | null): ProtocolMessage {
  return { v: 2, id, type: 'stream:end', error }
}

function streamCancel(id: string): ProtocolMessage {
  return { v: 2, id, type: 'stream:cancel' }
}

function streamSteer(id: string, text: string): ProtocolMessage {
  return { v: 2, id, type: 'stream:steer', text }
}

function streamStart(
  id: string,
  body: { message: string; session_id: string; config: Record<string, unknown> }
): ProtocolMessage {
  return { v: 2, id, type: 'stream:start', body }
}

export { encode, decodeFrame, ready, call, response, event, streamEnd, streamCancel, streamSteer, streamStart }
