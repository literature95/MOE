// read_file 工具 v2：多模态 + 分页读取（阶段 1）
// - offset/limit：文本按行分片；pages：多页文档翻页（v1 用 1-3 表示 PDF/大文件分块）
// - 图片：base64 data URL（≤5MB）；PDF：零依赖文本流提取（zlib 解压 stream，失败降级）；.ipynb → markdown cells
// - 记录 read mtime 供 edit_file 陈旧编辑校验
import fs from 'fs'
import path from 'path'
import zlib from 'zlib'
import { _resolve, type ToolDef } from './workspace'

const MAX_TEXT_BYTES = 100 * 1024
const MAX_IMAGE_BYTES = 5 * 1024 * 1024
const MAX_PDF_BYTES = 30 * 1024 * 1024
const MAX_CHARS = 100_000

// 绝对路径 → 最近 read 时的 { mtimeMs, size }（edit_file 陈旧校验消费）
// 双指纹：Windows 下同毫秒两次写入 mtimeMs 可能相同，size 兜底
const lastReadAt = new Map<string, { mtimeMs: number; size: number }>()

export function markRead(full: string): void {
  try {
    const st = fs.statSync(full)
    lastReadAt.set(full, { mtimeMs: st.mtimeMs, size: st.size })
  } catch (_e) {
    /* 忽略 */
  }
}

export interface ReadStamp {
  mtimeMs: number
  size: number
}

export function lastReadStamp(full: string): ReadStamp | undefined {
  return lastReadAt.get(full)
}

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg'])

// ===== PDF 零依赖文本提取（v1）=====

function _pdfText(buf: Buffer): string {
  // 提取所有 stream...endstream，逐段尝试 FlateDecode 解压 + ASCIIHex/ASCII85 不做（v1）
  const chunks: string[] = []
  const streamRe = /stream\r?\n([\s\S]*?)endstream/g
  let m: RegExpExecArray | null
  while ((m = streamRe.exec(buf.toString('latin1'))) !== null) {
    const raw = Buffer.from(m[1], 'latin1')
    let data: Buffer | null = null
    try {
      data = zlib.inflateRawSync(raw)
    } catch (_e) {
      data = raw
    }
    const text = _extractPdfTextOps(data.toString('latin1'))
    if (text) chunks.push(text)
    if (chunks.join('\n').length > MAX_CHARS) break
  }
  return chunks.join('\n').slice(0, MAX_CHARS)
}

/** 从 PDF 内容流提取 Tj/TJ 文本操作符（拉丁1 域内可读） */
function _extractPdfTextOps(stream: string): string {
  let out = ''
  // Tj: (text) Tj
  const tjRe = /\(((?:[^()\\]|\\.)*)\)\s*Tj/g
  let m: RegExpExecArray | null
  while ((m = tjRe.exec(stream)) !== null) {
    out += _unescapePdfText(m[1]) + ' '
  }
  // TJ: [(a)(b)] TJ
  const tjArrRe = /\[((?:\([^()\\]*\)|[^\]])*)\]\s*TJ/g
  while ((m = tjArrRe.exec(stream)) !== null) {
    const items = m[1].match(/\(((?:[^()\\]|\\.)*)\)/g) || []
    for (const it of items) out += _unescapePdfText(it.slice(1, -1))
    out += ' '
  }
  return out.trim()
}

function _unescapePdfText(s: string): string {
  return s
    .replace(/\\\(/g, '(')
    .replace(/\\\)/g, ')')
    .replace(/\\\\/g, '\\')
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '')
    .replace(/\\t/g, ' ')
}

// ===== ipynb → markdown =====

function _ipynbMarkdown(text: string): string {
  const nb = JSON.parse(text) as {
    cells?: Array<{ cell_type: string; source: string[] }>
  }
  if (!Array.isArray(nb.cells)) return '(invalid ipynb: no cells array)'
  const out: string[] = []
  for (const cell of nb.cells) {
    const src = Array.isArray(cell.source) ? cell.source.join('') : String(cell.source || '')
    if (cell.cell_type === 'markdown') {
      out.push(src.trimEnd())
    } else {
      out.push('```python\n' + src.trimEnd() + '\n```')
    }
    out.push('')
  }
  return out.join('\n').slice(0, MAX_CHARS)
}

// ===== 工具 =====

export const readFileTool: ToolDef = {
  name: 'read_file',
  description:
    '读取工作区内文件。文本按 offset/limit 分片；图片(base64 data URL ≤5MB)、PDF(v1 文本流)、.ipynb(markdown) 多模态；pages 用于多页文档翻页。',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '相对工作区根的文件路径' },
      offset: {
        type: 'number',
        description: '从第 N 行开始读（1 起），默认 1',
        default: 1,
      },
      limit: {
        type: 'number',
        description: '最多返回行数，默认全部；超 token 预算时用此参数分页',
      },
      pages: {
        type: 'number',
        description: '多页文档（PDF/超大文件）分页：1 起，每页约 400 行；文本文件与 offset/limit 互斥时以 offset/limit 为准',
      },
    },
    required: ['path'],
  },
  category: 'file',
  planSafe: true,
  needsWorkspace: true,
  visualInput: true,
  concurrent: true,
  truncate: 'head',
  async invoke(args) {
    const relPath = String(args.path || '')
    if (!relPath) throw new Error('path is required')
    const full = _resolve(relPath)
    if (!fs.existsSync(full)) throw new Error(`File not found: ${relPath}`)
    const stat = fs.statSync(full)
    if (stat.isDirectory()) throw new Error(`Is a directory: ${relPath}`)
    if (stat.size > MAX_TEXT_BYTES * 8 && !IMAGE_EXT.has(path.extname(full).toLowerCase())) {
      if (stat.size > MAX_PDF_BYTES && path.extname(full).toLowerCase() === '.pdf') {
        throw new Error(`PDF too large (>${MAX_PDF_BYTES / 1024 / 1024}MB)`)
      }
    }

    const ext = path.extname(full).toLowerCase()

    // 图片 → data URL
    if (IMAGE_EXT.has(ext)) {
      if (stat.size > MAX_IMAGE_BYTES) throw new Error(`Image too large (${stat.size} bytes > 5MB)`)
      const mime = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp', '.svg': 'image/svg+xml' }[ext]
      const b64 = fs.readFileSync(full).toString('base64')
      markRead(full)
      return `[image ${path.basename(full)} ${stat.size} bytes]\n![${path.basename(full)}](data:${mime};base64,${b64})`
    }

    // PDF → 文本流
    if (ext === '.pdf') {
      markRead(full)
      const text = _pdfText(fs.readFileSync(full))
      if (!text) return `[pdf ${path.basename(full)}: no extractable text stream]`
      const pagesArg = args.pages
      if (typeof pagesArg === 'number' && pagesArg >= 1) {
        const all = text.split(/\r?\n/)
        const size = 400
        const start = (pagesArg - 1) * size
        const chunk = all.slice(start, start + size)
        return `[pdf ${path.basename(full)} page ${pagesArg}, lines ${start + 1}-${start + chunk.length}/${all.length}]\n` + chunk.join('\n')
      }
      return `[pdf ${path.basename(full)} text extraction]\n${text}`
    }

    // .ipynb → markdown
    if (ext === '.ipynb') {
      markRead(full)
      try {
        return `[notebook ${path.basename(full)} as markdown]\n` + _ipynbMarkdown(fs.readFileSync(full, 'utf-8'))
      } catch (e) {
        return `[notebook parse failed: ${(e as Error).message}]`
      }
    }

    // 文本分片
    const content = fs.readFileSync(full, 'utf-8')
    if (content.length > MAX_CHARS) {
      throw new Error(`File too large (${content.length} chars > ${MAX_CHARS}); use offset/limit or pages to read in chunks`)
    }
    markRead(full)
    const allLines = content.split(/\r?\n/)
    let start = 0
    let end = allLines.length
    const offset = args.offset
    const limit = args.limit
    const pagesArg = args.pages
    if (typeof offset === 'number' && offset >= 1) start = Math.min(offset - 1, allLines.length)
    if (typeof pagesArg === 'number' && pagesArg >= 1 && typeof offset !== 'number' && typeof limit !== 'number') {
      const size = 400
      start = (pagesArg - 1) * size
      end = Math.min(start + size, allLines.length)
    }
    if (typeof limit === 'number' && limit >= 0) end = Math.min(start + limit, allLines.length)
    const chunk = allLines.slice(start, end)
    const tail = end < allLines.length ? `\n\n[truncated: showing lines ${start + 1}-${end} of ${allLines.length}; use offset/limit to continue]` : ''
    return chunk.join('\n') + tail
  },
}
