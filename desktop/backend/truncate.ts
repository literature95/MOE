// 工具输出截断（移植 pi harness/utils/truncate.ts 核心，见 TURN-BASED-LOOP.md §7.1）
// 双限制（行数/字节）谁先到谁生效；UTF-8 安全（按行切分，不产生半个字符）；绝不返回半行
// 发生截断时全量输出 spill 到 ~/.moe-agent/spill/<uuid>.out，附注给模型完整路径
import fs from 'fs'
import path from 'path'
import os from 'os'
import crypto from 'crypto'

export const DEFAULT_MAX_LINES = 2000
export const DEFAULT_MAX_BYTES = 50_000

export function getSpillDir(): string {
  return process.env.MOE_SPILL_DIR || path.join(os.homedir(), '.moe-agent', 'spill')
}

function writeSpill(fullText: string): string {
  const dir = getSpillDir()
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `${crypto.randomUUID()}.out`)
  fs.writeFileSync(file, fullText, 'utf8')
  return file
}

// 单行超限时的安全裁剪：按完整字符切，不拆断代理对/不超字节
function _cutToBytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  let out = ''
  for (const ch of text) {
    if (Buffer.byteLength(out + ch, 'utf8') > maxBytes) break
    out += ch
  }
  return out
}

function _truncate(text: string, mode: 'head' | 'tail', maxLines: number, maxBytes: number): string {
  if (text.length === 0) return text
  const endsWithNl = text.endsWith('\n')
  const lines = text.split(/\r?\n/)
  if (endsWithNl) lines.pop()
  const total = lines.length
  if (total === 0) return text

  let kept = 0
  let bytes = 0
  for (let i = 0; i < total; i++) {
    const line = mode === 'head' ? lines[i] : lines[total - 1 - i]
    const lb = Buffer.byteLength(line, 'utf8') + 1
    if (kept >= maxLines || bytes + lb > maxBytes) break
    bytes += lb
    kept++
  }

  if (kept === total) return text

  const keptLines = mode === 'head' ? lines.slice(0, kept) : lines.slice(total - kept)
  const first = mode === 'head' ? 1 : total - kept + 1
  const last = kept === 0 ? first : mode === 'head' ? kept : total
  let body = keptLines.join('\n')

  // 单行就超限时：字节安全裁剪首行，保证有内容可看
  if (kept === 0) {
    const line = mode === 'head' ? lines[0] : lines[total - 1]
    body = _cutToBytes(line, maxBytes)
  }
  if (endsWithNl || kept === 0) body += '\n'

  const spillPath = writeSpill(text)
  return `${body}\n[Showing lines ${first}-${last} of ${total}. Full output: ${spillPath}]`
}

export function truncateHead(text: string, maxLines = DEFAULT_MAX_LINES, maxBytes = DEFAULT_MAX_BYTES): string {
  return _truncate(text, 'head', maxLines, maxBytes)
}

export function truncateTail(text: string, maxLines = DEFAULT_MAX_LINES, maxBytes = DEFAULT_MAX_BYTES): string {
  return _truncate(text, 'tail', maxLines, maxBytes)
}
