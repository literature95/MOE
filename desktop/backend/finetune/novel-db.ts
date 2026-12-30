// txt 小说数据库：每本小说一个 txt 文件落盘，元数据 JSON 为真相源，SQLite 为可选检索镜像。
// 与任务索引同构：node:sqlite 不可用时（Electron 内置 Node 20）自动降级为纯 JSON，不影响功能。
// 中文 txt 常见 UTF-8 / GBK / GB18030，按 BOM → 严格 UTF-8 → GB18030 顺序解码。
import fs from 'fs'
import os from 'os'
import path from 'path'
import crypto from 'crypto'

export interface NovelRecord {
  id: string
  title: string
  author: string
  fileName: string
  encoding: string
  bytes: number
  chars: number
  paragraphs: number
  sha256: string
  tags: string[]
  notes: string
  importedAt: string
  updatedAt: string
}

export interface NovelImportInput {
  title?: string
  author?: string
  fileName?: string
  /** 直接传文本 */
  content?: string
  /** 传本地 txt 绝对路径（导入用户磁盘上的小说） */
  filePath?: string
  /** 前端文件选择器上传的 base64 内容 */
  contentBase64?: string
  tags?: string[]
  notes?: string
}

export interface NovelImportResult {
  ok: boolean
  book?: NovelRecord
  duplicate?: NovelRecord
  error?: string
}

export interface NovelContentResult {
  ok: boolean
  book?: NovelRecord
  content?: string
  totalChars?: number
  offset?: number
  hasMore?: boolean
  error?: string
}

export interface NovelStats {
  count: number
  totalChars: number
  totalBytes: number
  tags: string[]
  dbPath: string
  sqliteAvailable: boolean
}

interface NovelIndex {
  version: number
  books: NovelRecord[]
}

interface Stmt {
  run: (...args: unknown[]) => unknown
  get: (...args: unknown[]) => unknown
  all: (...args: unknown[]) => unknown[]
}
interface Db {
  exec: (sql: string) => void
  prepare: (sql: string) => Stmt
  close: () => void
}

const MAX_NOVEL_BYTES = 200 * 1024 * 1024
let sqliteModule: { DatabaseSync: new (file: string) => Db } | null | undefined
let cachedDb: { dir: string; db: Db } | null = null

export function novelsRoot(): string {
  return path.resolve(process.env.MOE_NOVELS_DIR || path.join(os.homedir(), '.moe', 'novels'))
}

function booksDir(): string {
  return path.join(novelsRoot(), 'books')
}

function indexPath(): string {
  return path.join(novelsRoot(), 'index.json')
}

function sqlitePath(): string {
  return path.join(novelsRoot(), 'novels.sqlite')
}

function safeId(id: string): boolean {
  return /^novel_[a-f0-9]{12}$/i.test(id)
}

function loadSqlite(): { DatabaseSync: new (file: string) => Db } | null {
  if (sqliteModule !== undefined) return sqliteModule
  if (process.env.MOE_NOVELS_SQLITE === '0') {
    sqliteModule = null
    return null
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('node:sqlite') as { DatabaseSync: new (file: string) => Db }
    sqliteModule = mod && typeof mod.DatabaseSync === 'function' ? mod : null
  } catch (_e) {
    sqliteModule = null
  }
  return sqliteModule
}

export function isNovelSqliteAvailable(): boolean {
  return loadSqlite() !== null
}

function openDb(): Db | null {
  const mod = loadSqlite()
  if (!mod) return null
  const dir = novelsRoot()
  if (cachedDb && cachedDb.dir === dir) return cachedDb.db
  if (cachedDb) {
    try {
      cachedDb.db.close()
    } catch (_e) {
      /* 忽略 */
    }
    cachedDb = null
  }
  try {
    fs.mkdirSync(dir, { recursive: true })
    const db = new mod.DatabaseSync(sqlitePath())
    db.exec(`CREATE TABLE IF NOT EXISTS novels (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      author TEXT NOT NULL,
      file_name TEXT NOT NULL,
      encoding TEXT NOT NULL,
      bytes INTEGER NOT NULL,
      chars INTEGER NOT NULL,
      paragraphs INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      tags TEXT NOT NULL,
      notes TEXT NOT NULL,
      imported_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`)
    cachedDb = { dir, db }
    return db
  } catch (_e) {
    return null
  }
}

/** 关闭缓存的 SQLite 连接（测试清理临时目录前调用） */
export function closeNovelDb(): void {
  if (!cachedDb) return
  try {
    cachedDb.db.close()
  } catch (_e) {
    /* 忽略 */
  }
  cachedDb = null
}

function syncSqlite(books: NovelRecord[]): void {
  const db = openDb()
  if (!db) return
  try {
    db.exec('BEGIN IMMEDIATE')
    db.exec('DELETE FROM novels')
    const stmt = db.prepare(
      'INSERT INTO novels VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
    for (const b of books) {
      stmt.run(
        b.id, b.title, b.author, b.fileName, b.encoding, b.bytes, b.chars,
        b.paragraphs, b.sha256, JSON.stringify(b.tags), b.notes, b.importedAt, b.updatedAt
      )
    }
    db.exec('COMMIT')
  } catch (_e) {
    try {
      db.exec('ROLLBACK')
    } catch (_e2) {
      /* 忽略 */
    }
  }
}

export function ensureNovelDb(): void {
  fs.mkdirSync(booksDir(), { recursive: true })
  if (!fs.existsSync(indexPath())) writeIndex({ version: 1, books: [] })
}

function readIndex(): NovelIndex {
  ensureNovelDb()
  try {
    const raw = fs.readFileSync(indexPath(), 'utf-8')
    const parsed = JSON.parse(raw) as Partial<NovelIndex>
    if (parsed && Array.isArray(parsed.books)) {
      return { version: 1, books: parsed.books.filter((b) => !!b && safeId(String(b.id))) }
    }
  } catch (_e) {
    /* 索引损坏时重建 */
  }
  return { version: 1, books: [] }
}

function writeIndex(idx: NovelIndex): void {
  const tmp = `${indexPath()}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(idx, null, 2), 'utf-8')
  fs.renameSync(tmp, indexPath())
  syncSqlite(idx.books)
}

/** 从 UTF-8 / GB18030 / BOM 解码中文 txt */
export function decodeNovelBuffer(buf: Buffer): { text: string; encoding: string } {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return { text: buf.subarray(3).toString('utf-8'), encoding: 'utf-8-bom' }
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return { text: buf.subarray(2).toString('utf16le'), encoding: 'utf-16le' }
  }
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(buf), encoding: 'utf-8' }
  } catch (_e) {
    /* 不是合法 UTF-8，尝试中文 GB18030（兼容 GBK/GB2312） */
  }
  try {
    return { text: new TextDecoder('gb18030').decode(buf), encoding: 'gb18030' }
  } catch (_e) {
    return { text: buf.toString('latin1'), encoding: 'latin1' }
  }
}

function normalizeText(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(/\u0000/g, '')
}

function textStats(text: string): { chars: number; paragraphs: number } {
  const chars = text.replace(/\s/g, '').length
  const paragraphs = text.split(/\n+/).filter((line) => line.trim().length > 0).length
  return { chars, paragraphs }
}

function bookFilePath(id: string): string {
  if (!safeId(id)) throw new Error('非法小说 id')
  return path.join(booksDir(), `${id}.txt`)
}

function cleanTags(tags?: string[]): string[] {
  return (tags || []).map((t) => String(t).trim()).filter(Boolean).slice(0, 12)
}

function cleanFileName(name: string): string {
  return path.basename(String(name || '未命名.txt')).replace(/[\\/:*?"<>|]/g, '_').slice(0, 160)
}

export function listNovels(): NovelRecord[] {
  return readIndex().books.sort((a, b) => b.importedAt.localeCompare(a.importedAt))
}

export function getNovel(id: string): NovelRecord | null {
  return readIndex().books.find((b) => b.id === id) || null
}

export function getNovelText(id: string): string | null {
  const book = getNovel(id)
  if (!book) return null
  try {
    return normalizeText(fs.readFileSync(bookFilePath(id), 'utf-8'))
  } catch (_e) {
    return null
  }
}

export function getNovelContent(id: string, offset = 0, limit = 8000): NovelContentResult {
  const book = getNovel(id)
  if (!book) return { ok: false, error: '小说不存在' }
  const text = getNovelText(id)
  if (text === null) return { ok: false, error: '小说文件读取失败' }
  const start = Math.max(0, Math.floor(offset))
  const size = Math.min(50000, Math.max(1, Math.floor(limit)))
  return {
    ok: true,
    book,
    content: text.slice(start, start + size),
    totalChars: text.length,
    offset: start,
    hasMore: start + size < text.length,
  }
}

export function importNovel(input: NovelImportInput): NovelImportResult {
  let buf: Buffer
  let fileName = cleanFileName(input.fileName || '')
  if (input.filePath) {
    const resolved = path.resolve(input.filePath)
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      return { ok: false, error: '文件不存在' }
    }
    if (fs.statSync(resolved).size > MAX_NOVEL_BYTES) {
      return { ok: false, error: '单本小说不得超过 200MB' }
    }
    buf = fs.readFileSync(resolved)
    if (!fileName || fileName === '未命名.txt') fileName = cleanFileName(path.basename(resolved))
  } else if (typeof input.contentBase64 === 'string') {
    buf = Buffer.from(input.contentBase64, 'base64')
  } else if (typeof input.content === 'string') {
    buf = Buffer.from(input.content, 'utf-8')
  } else {
    return { ok: false, error: '需要提供 filePath / content / contentBase64' }
  }
  if (buf.length === 0) return { ok: false, error: '文件内容为空' }
  if (buf.length > MAX_NOVEL_BYTES) return { ok: false, error: '单本小说不得超过 200MB' }

  const { text, encoding } = decodeNovelBuffer(buf)
  const normalized = normalizeText(text)
  const stats = textStats(normalized)
  if (stats.chars < 10) return { ok: false, error: '有效正文少于 10 字，疑似不是小说文本' }
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex')

  const idx = readIndex()
  const dup = idx.books.find((b) => b.sha256 === sha256)
  if (dup) return { ok: false, duplicate: dup, error: `已存在同名内容：${dup.title}` }

  const id = `novel_${crypto.randomBytes(6).toString('hex')}`
  fs.writeFileSync(bookFilePath(id), normalized, 'utf-8')
  const now = new Date().toISOString()
  const baseName = fileName.replace(/\.(txt|text)$/i, '')
  const record: NovelRecord = {
    id,
    title: String(input.title || baseName || '未命名小说').trim().slice(0, 160),
    author: String(input.author || '').trim().slice(0, 80),
    fileName,
    encoding,
    bytes: buf.length,
    chars: stats.chars,
    paragraphs: stats.paragraphs,
    sha256,
    tags: cleanTags(input.tags),
    notes: String(input.notes || '').trim().slice(0, 1000),
    importedAt: now,
    updatedAt: now,
  }
  idx.books.push(record)
  writeIndex(idx)
  return { ok: true, book: record }
}

export function updateNovelMeta(
  id: string,
  patch: { title?: string; author?: string; tags?: string[]; notes?: string }
): NovelRecord | null {
  const idx = readIndex()
  const book = idx.books.find((b) => b.id === id)
  if (!book) return null
  if (patch.title !== undefined) book.title = String(patch.title).trim().slice(0, 160) || book.title
  if (patch.author !== undefined) book.author = String(patch.author).trim().slice(0, 80)
  if (patch.tags !== undefined) book.tags = cleanTags(patch.tags)
  if (patch.notes !== undefined) book.notes = String(patch.notes).trim().slice(0, 1000)
  book.updatedAt = new Date().toISOString()
  writeIndex(idx)
  return book
}

export function deleteNovel(id: string): boolean {
  const idx = readIndex()
  const before = idx.books.length
  idx.books = idx.books.filter((b) => b.id !== id)
  if (idx.books.length === before) return false
  try {
    fs.unlinkSync(bookFilePath(id))
  } catch (_e) {
    /* 文件可能已丢失，仍清理索引 */
  }
  writeIndex(idx)
  return true
}

export function searchNovels(query: string, limit = 20): Array<{ book: NovelRecord; snippet: string }> {
  const q = String(query || '').trim().toLowerCase()
  if (!q) return []
  const out: Array<{ book: NovelRecord; snippet: string }> = []
  for (const book of listNovels()) {
    const metaHit = `${book.title} ${book.author} ${book.tags.join(' ')}`.toLowerCase().includes(q)
    const text = getNovelText(book.id) || ''
    const at = text.toLowerCase().indexOf(q)
    if (metaHit || at >= 0) {
      const snippet = at >= 0
        ? text.slice(Math.max(0, at - 40), at + 80).replace(/\s+/g, ' ')
        : ''
      out.push({ book, snippet })
      if (out.length >= limit) break
    }
  }
  return out
}

export function novelStats(): NovelStats {
  const books = readIndex().books
  const tags = new Set<string>()
  for (const b of books) for (const t of b.tags) tags.add(t)
  return {
    count: books.length,
    totalChars: books.reduce((s, b) => s + b.chars, 0),
    totalBytes: books.reduce((s, b) => s + b.bytes, 0),
    tags: [...tags].sort(),
    dbPath: novelsRoot(),
    sqliteAvailable: isNovelSqliteAvailable(),
  }
}
