// HTML 世界：把「单文件 HTML」当成一个自成一体的世界收藏、打开、玩。
// 一个世界 = 一个目录：~/.moe/html-worlds/<id>/index.html + meta.json
// 目录可用 MOE_WORLDS_DIR 覆盖（测试隔离）。世界不联网、不依赖后端，删了目录就彻底消失。
import fs from 'fs'
import os from 'os'
import path from 'path'
import { randomBytes } from 'crypto'
import { readJson, writeJson } from '../store/io'

export interface HtmlWorld {
  id: string
  title: string
  /** index.html 的字节数 */
  bytes: number
  addedAt: string
  updatedAt: string
  /** 导入来源（原文件名或路径，仅作展示与溯源） */
  source?: string
}

/** 单个世界的大小上限：与 HTTP 请求体上限（10MB）留出余量，足够装下单文件游戏 */
export const MAX_WORLD_BYTES = 8 * 1024 * 1024
const MAX_TITLE_CHARS = 80
const ID_RE = /^w_[a-f0-9]{8}$/

export function worldsRoot(): string {
  return process.env.MOE_WORLDS_DIR || path.join(os.homedir(), '.moe', 'html-worlds')
}

function safeId(id: unknown): string | null {
  const s = String(id || '').trim()
  return ID_RE.test(s) ? s : null
}

function worldDir(id: string): string {
  return path.join(worldsRoot(), id)
}

function htmlPath(id: string): string {
  return path.join(worldDir(id), 'index.html')
}

function metaPath(id: string): string {
  return path.join(worldDir(id), 'meta.json')
}

function newWorldId(): string {
  for (;;) {
    const id = `w_${randomBytes(4).toString('hex')}`
    if (!fs.existsSync(worldDir(id))) return id
  }
}

function decodeEntities(s: string): string {
  return s
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, d: string) => {
      const code = Number(d)
      return code > 0 && code < 0x110000 ? String.fromCodePoint(code) : ''
    })
    .replace(/&amp;/gi, '&')
}

/** 从 HTML 里取 <title>；取不到就用调用方给的兜底名 */
export function extractWorldTitle(html: string, fallback = '未命名世界'): string {
  const m = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)
  const raw = m ? decodeEntities(m[1]).replace(/\s+/g, ' ').trim() : ''
  const title = raw || String(fallback || '').trim() || '未命名世界'
  return title.slice(0, MAX_TITLE_CHARS)
}

function looksLikeHtml(html: string): boolean {
  if (!html || !html.trim()) return false
  if (html.includes('\u0000')) return false
  return /<[a-z!/][^>]*>/i.test(html.slice(0, 8192))
}

function normalizeTitle(title: unknown): string {
  return String(title ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE_CHARS)
}

/** 读一个世界的 meta；meta 缺失或损坏时按 index.html 自愈（不写盘，保存时自然落盘） */
function loadMeta(id: string): HtmlWorld | null {
  const dir = worldDir(id)
  if (!fs.existsSync(dir)) return null
  const meta = readJson<HtmlWorld | null>(metaPath(id), null)
  if (meta && typeof meta === 'object' && meta.id === id) {
    if (!fs.existsSync(htmlPath(id))) return null
    const stat = fs.statSync(htmlPath(id))
    if (typeof meta.title !== 'string' || !meta.title.trim()) {
      meta.title = extractWorldTitle(fs.readFileSync(htmlPath(id), 'utf-8'))
    }
    meta.bytes = stat.size
    return meta
  }
  // 只有 index.html 的裸目录（手动拷进来的）也认，按文件补一份 meta
  const f = htmlPath(id)
  if (!fs.existsSync(f)) return null
  const stat = fs.statSync(f)
  const now = stat.mtime.toISOString()
  return {
    id,
    title: extractWorldTitle(fs.readFileSync(f, 'utf-8')),
    bytes: stat.size,
    addedAt: now,
    updatedAt: now,
  }
}

/** 列出全部世界（按最近改动倒序）；目录不存在时返回空列表 */
export function listWorlds(): HtmlWorld[] {
  const root = worldsRoot()
  if (!fs.existsSync(root)) return []
  const out: HtmlWorld[] = []
  for (const name of fs.readdirSync(root)) {
    const id = safeId(name)
    if (!id) continue
    const w = loadMeta(id)
    if (w) out.push(w)
  }
  out.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
  return out
}

export function getWorld(id: string): HtmlWorld | null {
  const safe = safeId(id)
  return safe ? loadMeta(safe) : null
}

/** 读世界的完整 HTML（用于前端 iframe 展示） */
export function readWorldHtml(id: string): { world: HtmlWorld; html: string } | null {
  const safe = safeId(id)
  if (!safe) return null
  const world = loadMeta(safe)
  if (!world) return null
  try {
    const html = fs.readFileSync(htmlPath(safe), 'utf-8')
    return { world, html }
  } catch (_e) {
    return null
  }
}

export interface ImportWorldInput {
  /** 直接给 HTML 内容（浏览器文件选择 / 拖拽 / AI 产出） */
  html?: string
  /** 或者给本机绝对路径（桌面端从磁盘导入） */
  path?: string
  title?: string
  source?: string
}

export function importWorld(input: ImportWorldInput): HtmlWorld {
  let html = typeof input.html === 'string' ? input.html : ''
  let source = typeof input.source === 'string' ? input.source.trim() : ''
  let fallbackTitle = ''
  const fromPath = typeof input.path === 'string' ? input.path.trim() : ''
  if (fromPath) {
    if (!fs.existsSync(fromPath) || !fs.statSync(fromPath).isFile()) {
      throw new Error(`找不到文件：${fromPath}`)
    }
    const bytes = fs.statSync(fromPath).size
    if (bytes > MAX_WORLD_BYTES) {
      throw new Error(`文件超过 ${Math.round(MAX_WORLD_BYTES / 1024 / 1024)}MB 上限`)
    }
    html = fs.readFileSync(fromPath, 'utf-8')
    fallbackTitle = path.basename(fromPath).replace(/\.html?$/i, '')
    if (!source) source = fromPath
  }
  // 没给标题时：优先 <title>，其次来源文件名；index.html 这种通用名不算数
  if (!fallbackTitle && source) fallbackTitle = path.basename(source).replace(/\.html?$/i, '')
  if (/^index$/i.test(fallbackTitle)) fallbackTitle = ''
  if (!looksLikeHtml(html)) throw new Error('不是有效的 HTML 文件')
  const size = Buffer.byteLength(html, 'utf-8')
  if (size > MAX_WORLD_BYTES) {
    throw new Error(`HTML 超过 ${Math.round(MAX_WORLD_BYTES / 1024 / 1024)}MB 上限`)
  }
  const id = newWorldId()
  const now = new Date().toISOString()
  const world: HtmlWorld = {
    id,
    title: normalizeTitle(input.title) || extractWorldTitle(html, fallbackTitle),
    bytes: size,
    addedAt: now,
    updatedAt: now,
    ...(source ? { source: source.slice(0, 400) } : {}),
  }
  fs.mkdirSync(worldDir(id), { recursive: true })
  fs.writeFileSync(htmlPath(id), html, 'utf-8')
  writeJson(metaPath(id), world)
  return world
}

export function renameWorld(id: string, title: string): HtmlWorld | null {
  const safe = safeId(id)
  if (!safe) return null
  const world = loadMeta(safe)
  if (!world) return null
  const next = normalizeTitle(title)
  if (!next) return null
  world.title = next
  world.updatedAt = new Date().toISOString()
  writeJson(metaPath(safe), world)
  return world
}

/** 删除世界：连目录一起删（不可恢复）；不存在返回 false */
export function deleteWorld(id: string): boolean {
  const safe = safeId(id)
  if (!safe) return false
  const dir = worldDir(safe)
  if (!fs.existsSync(dir)) return false
  try {
    fs.rmSync(dir, { recursive: true, force: true })
    return true
  } catch (_e) {
    return false
  }
}
