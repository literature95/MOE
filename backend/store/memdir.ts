// T2.1 文件式持久记忆 + 选择性召回（CC src/memdir/ 模式降级）
// MEMORY.md 索引（200 行 / 25KB 上限）+ 单文件单记忆 + 查询时 LLM 从清单选 ≤5 条注入
// 零依赖：索引为纯文本行，记忆为独立 .md 文件
import fs from 'fs'
import path from 'path'
import os from 'os'
import { getLLM } from '../models/llm'
import type { LLMConfig } from '../models/llm'

const _MEMDIR = path.join(os.homedir(), '.moe-agent', 'memdir')
const _INDEX_NAME = 'MEMORY.md'
const _MAX_LINES = 200
const _MAX_BYTES = 25 * 1024

// 测试注入目录（默认真实 memdir；setMemdirDir 切换，测试后必须恢复）
let _overrideDir: string | null = null
export function setMemdirDir(dir: string | null): void {
  _overrideDir = dir
}

function memdirPath(): string {
  const d = _overrideDir || _MEMDIR
  fs.mkdirSync(d, { recursive: true })
  return d
}

function indexPath(): string {
  return path.join(memdirPath(), _INDEX_NAME)
}

// 原子写：写 .tmp 后重命名。Windows 上目标/临时文件被瞬时占用
// （杀软扫描、句柄未释放）时 renameSync 偶发 EPERM/EBUSY，属于瞬时竞态，
// 短退避重试避免把一次性锁冲突误判为硬失败。
function _atomicWrite(p: string, text: string): void {
  fs.mkdirSync(path.dirname(p), { recursive: true })
  let lastErr: unknown = null
  for (let attempt = 0; attempt < 3; attempt++) {
    const tmp = `${p}.${Date.now()}-${attempt}.tmp`
    try {
      fs.writeFileSync(tmp, text, 'utf-8')
      fs.renameSync(tmp, p)
      return
    } catch (e) {
      lastErr = e
      try {
        fs.unlinkSync(tmp)
      } catch {
        /* 忽略 */
      }
      if (attempt < 2) {
        // 同步短退避（≤90ms）：给 Windows 文件系统/杀软释放锁的时间
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30 * (attempt + 1))
      }
    }
  }
  throw lastErr
}

// ===== 索引读写 =====

/** 读取索引行（跳过 # 头注释），损坏/缺失返回空数组 */
export function readIndexLines(): string[] {
  const p = indexPath()
  if (!fs.existsSync(p)) return []
  try {
    const lines = fs.readFileSync(p, 'utf-8').split('\n')
    return lines.filter((l) => l.trim() && !l.trim().startsWith('#'))
  } catch {
    return []
  }
}

function writeIndex(lines: string[]): void {
  const header = '# MEMORY 索引（自动维护）\n# 格式：- [标题] | 标签 | 摘要 | 时间 | 文件名\n'
  // 25KB 上限：超限从最旧裁起（保留行内容完整性）
  let text = header + lines.join('\n')
  while (Buffer.byteLength(text, 'utf-8') > _MAX_BYTES && lines.length > 1) {
    lines.shift()
    text = header + lines.join('\n')
  }
  const p = indexPath()
  _atomicWrite(p, text)
}

function _fmtTime(ms: number): string {
  return new Date(ms).toISOString()
}

function _escapeMeta(s: string): string {
  return String(s).replace(/[\r\n|]/g, ' ').trim()
}

function _nextFileName(): string {
  let max = 0
  for (const f of fs.readdirSync(memdirPath())) {
    const m = f.match(/^m(\d+)\.md$/)
    if (m) max = Math.max(max, parseInt(m[1], 10))
  }
  return `m${max + 1}.md`
}

export interface MemoryEntry {
  title: string
  tags: string[]
  summary: string
  time: string
  filename: string
}

/** 解析索引行 → 结构化条目；无法解析返回 null */
export function parseIndexLine(line: string): MemoryEntry | null {
  const m = line.match(/^- \[(.+?)\] \| (.*?) \| (.*?) \| (.*?) \| (\S+)$/)
  if (!m) return null
  return {
    title: m[1],
    tags: m[2].split(',').map((t) => t.trim()).filter(Boolean),
    summary: m[3],
    time: m[4],
    filename: m[5],
  }
}

// ===== 记忆操作 =====

/** 写入一条记忆：内容落单文件 + 索引追加（超限裁最旧） */
export function addMemory(title: string, content: string, tags: string[] = []): string {
  const filename = _nextFileName()
  const now = _fmtTime(Date.now())
  const fileText = `# ${title}\n\n- 创建时间: ${now}\n- 标签: ${tags.join(', ')}\n\n${content.trim()}\n`
  const fpath = path.join(memdirPath(), filename)
  _atomicWrite(fpath, fileText)
  const summary = content.trim().replace(/\s+/g, ' ').slice(0, 120)
  const lines = readIndexLines()
  lines.push(`- [${_escapeMeta(title)}] | ${tags.map(_escapeMeta).join(',')} | ${_escapeMeta(summary)} | ${now} | ${filename}`)
  if (lines.length > _MAX_LINES) lines.splice(0, lines.length - _MAX_LINES)
  writeIndex(lines)
  return filename
}

/** 删除记忆：按标题或文件名匹配，返回是否删除 */
export function deleteMemory(titleOrFile: string): boolean {
  const lines = readIndexLines()
  const target = titleOrFile.trim()
  let removed = false
  const keep = lines.filter((l) => {
    const e = parseIndexLine(l)
    if (!e) return true
    if (e.filename === target || e.title === target) {
      removed = true
      try {
        fs.unlinkSync(path.join(memdirPath(), e.filename))
      } catch {
        /* 文件已不存在 */
      }
      return false
    }
    return true
  })
  if (removed) writeIndex(keep)
  return removed
}

/** 索引清单全文（工具返回给模型看） */
export function listMemories(): string {
  const lines = readIndexLines()
  if (!lines.length) return '（记忆库为空）'
  return lines.join('\n')
}

/** 读单条记忆全文；缺失/损坏返回 null */
export function readMemoryText(filename: string): string | null {
  const safe = filename.replace(/[^A-Za-z0-9._-]/g, '')
  const p = path.join(memdirPath(), safe)
  if (!fs.existsSync(p) || !fs.statSync(p).isFile()) return null
  try {
    return fs.readFileSync(p, 'utf-8')
  } catch {
    return null
  }
}

// ===== 选择性召回 =====

export interface RecallLLMConfig {
  provider: string
  base_url?: string
  api_key?: string
  model: string
  temperature?: number
  max_tokens?: number
}

const RECALL_PROMPT = (query: string, context: string, indexText: string): string =>
  `你是记忆检索器。下面是从记忆库索引提取的候选清单（每行：标题 | 标签 | 摘要 | 时间 | 文件名）。\n\n${indexText}\n\n当前用户问题：${query}\n${context ? `近期对话要点：${context}\n` : ''}请选择最相关的记忆（最多 5 条），仅输出 JSON 数组（文件名列表），例如：["m3.md","m7.md"]。不要输出任何其他内容。`

/**
 * LLM 从索引清单选择 ≤5 条相关记忆；失败/异常返回空数组（降级不阻塞主流程）。
 * 主链路之外独立 LLM 调用，未注入 system prompt、不递归、不计入会话 usage。
 */
export async function recallMemories(
  query: string,
  llmCfg: RecallLLMConfig,
  signal?: AbortSignal
): Promise<string[]> {
  const indexText = listMemories()
  if (indexText === '（记忆库为空）') return []
  const context = query.length > 400 ? query.slice(0, 400) : query
  try {
    const llm = getLLM({
      provider: llmCfg.provider,
      base_url: llmCfg.base_url,
      api_key: llmCfg.api_key,
      model: llmCfg.model,
      temperature: 0,
      max_tokens: llmCfg.max_tokens ?? 256,
    })
    let text = ''
    for await (const ev of llm.astream(
      [{ role: 'user', content: RECALL_PROMPT(context, '', indexText) }],
      undefined,
      signal
    )) {
      if (ev.type === 'token') text += ev.content
    }
    const parsed = JSON.parse(text)
    const list = Array.isArray(parsed) ? parsed.map((x) => String(x)) : []
    return list
      .map((f) => f.replace(/^["']|["']$/g, '').trim())
      .filter((f) => /^m\d+\.md$/.test(f))
      .slice(0, 5)
  } catch {
    return []
  }
}

/** 组装召回注入文本：选中的记忆全文拼接（标题 + 内容） */
export function buildMemoryInjection(filenames: string[]): string {
  if (!filenames.length) return ''
  const parts: string[] = []
  for (const f of filenames) {
    const text = readMemoryText(f)
    if (!text) continue
    parts.push(text.trim())
  }
  if (!parts.length) return ''
  return `\n\n## 记忆库（自动召回）\n${parts.join('\n\n---\n\n')}`
}
