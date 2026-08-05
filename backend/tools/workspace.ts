// 工作区文件工具：read_file 独立于 read-file.ts（多模态），write_file/edit_file 就地升级
// @tool 装饰器 → 普通函数 + JSON Schema parameters（供 OpenAI tools 字段使用）
import fs from 'fs'
import path from 'path'
import { lineDiff, createdSummary, unchangedSummary } from './diff'
import { markRead, lastReadStamp } from './read-file'
import type { ToolDef } from '../types'

let _workspaceRoot: string | null = null

function setWorkspace(p: string): void {
  _workspaceRoot = path.resolve(p)
  if (!fs.existsSync(_workspaceRoot)) {
    fs.mkdirSync(_workspaceRoot, { recursive: true })
  }
}

/** 当前工作区（registry 门控与权限判定用；未设置时返回 null） */
function getWorkspace(): string | null {
  return _workspaceRoot
}

/**
 * 解析相对路径为绝对路径，并做越界保护。
 */
function _resolve(relPath: string): string {
  if (_workspaceRoot === null) throw new Error('Workspace not set')
  const full = path.resolve(_workspaceRoot, relPath)
  // 越界保护：规范化后必须以 workspaceRoot 为前缀
  const root = _workspaceRoot + path.sep
  if (full !== _workspaceRoot && !full.startsWith(root)) {
    throw new Error(`Access denied: ${relPath} is outside workspace`)
  }
  return full
}

// ===== 工具实现 =====

async function writeFile(args: { path: string; content: string }): Promise<string> {
  const full = _resolve(args.path)
  let oldText: string | null = null
  try {
    oldText = fs.readFileSync(full, 'utf-8')
  } catch (_e) {
    /* 文件不存在 */
  }
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, args.content, 'utf-8')
  markRead(full)
  if (oldText === null) return 'ok\n' + createdSummary(args.path).diff
  if (oldText === args.content) return 'ok\n' + unchangedSummary().diff
  const diff = lineDiff(oldText, args.content)
  return `ok\n[diff]\n${diff}`
}

async function editFile(args: {
  path: string
  old: string
  new: string
  replace_all?: boolean
}): Promise<string> {
  const full = _resolve(args.path)
  if (!fs.existsSync(full)) throw new Error(`File not found: ${args.path} (must read before edit)`)
  const stat = fs.statSync(full)
  // 必须先 read + mtime/size 双指纹校验拒绝陈旧编辑
  const lastRead = lastReadStamp(full)
  if (lastRead === undefined) {
    throw new Error(`File not read: ${args.path} — must call read_file first`)
  }
  if (lastRead.mtimeMs !== stat.mtimeMs || lastRead.size !== stat.size) {
    throw new Error(`File changed since read: ${args.path} — re-read before editing`)
  }
  const content = fs.readFileSync(full, 'utf-8')
  let replaced: string
  if (args.replace_all) {
    if (!content.includes(args.old)) throw new Error(`Pattern not found in ${args.path}`)
    replaced = content.split(args.old).join(args.new)
  } else {
    if (!content.includes(args.old)) throw new Error(`Pattern not found in ${args.path}`)
    replaced = content.replace(args.old, args.new)
  }
  fs.writeFileSync(full, replaced, 'utf-8')
  markRead(full)
  const diff = lineDiff(content, replaced)
  return `ok\n[diff]\n${diff}`
}

function listFiles(args: { pattern?: string }): string {
  const pattern = args.pattern || '*'
  if (_workspaceRoot === null) return '[]'
  const files: string[] = []
  _rglob(_workspaceRoot, pattern, files)
  return JSON.stringify(
    files.map((f) => path.relative(_workspaceRoot!, f).replace(/\\/g, '/'))
  )
}

function _rglob(dir: string, pattern: string, out: string[]): void {
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch (_e) {
    return
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      _rglob(full, pattern, out)
    } else if (entry.isFile() && _matchGlob(entry.name, pattern)) {
      out.push(full)
    }
  }
}

function _matchGlob(name: string, pattern: string): boolean {
  if (pattern === '*' || pattern === '**') return true
  const re = new RegExp(
    '^' +
      pattern
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*/g, '.*')
        .replace(/\?/g, '.') +
      '$'
  )
  return re.test(name)
}

// ===== 工具定义 =====
// 注意：read_file 由 read-file.ts 提供（多模态），write_file/edit_file 升级为异步版在此定义，
// list_files 保留（同步向后兼容，registry 中由 glob 取代）

function _getPath(args: Record<string, unknown>): string | null {
  try {
    return _resolve(String(args.path || ''))
  } catch (_e) {
    return null
  }
}

const WORKSPACE_TOOLS: ToolDef[] = [
  {
    name: 'write_file',
    description:
      'Write content to a file in the workspace. Creates parent directories if needed. Returns line-level diff when the file existed.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative path to the file' },
        content: { type: 'string', description: 'Content to write' },
      },
      required: ['path', 'content'],
    },
    category: 'file',
    needsWorkspace: true,
    truncate: 'none',
    getPath: _getPath,
    invoke: writeFile as (args: Record<string, unknown>) => string | Promise<string>,
  },
  {
    name: 'edit_file',
    description:
      "Replace 'old' text with 'new' text in a workspace file. Requires read_file first (stale-edit guard by mtime); replace_all replaces every occurrence. Returns line-level diff.",
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative path to the file' },
        old: { type: 'string', description: 'Text to find' },
        new: { type: 'string', description: 'Replacement text' },
        replace_all: {
          type: 'boolean',
          description: 'Replace all occurrences (default: first only)',
          default: false,
        },
      },
      required: ['path', 'old', 'new'],
    },
    category: 'file',
    needsWorkspace: true,
    truncate: 'none',
    getPath: _getPath,
    invoke: editFile as (args: Record<string, unknown>) => string | Promise<string>,
  },
  {
    name: 'list_files',
    description: 'List files in the workspace matching a glob pattern. Returns JSON array.',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Glob pattern (default *)', default: '*' },
      },
    },
    invoke: listFiles as (args: Record<string, unknown>) => string,
  },
]

// 同步版:仅迭代旧 list_files(向后兼容旧调用方)。
// 异步工具(read_file/write_file/edit_file/grep/glob/web/bash...)走 registry.ts 的 async executeToolCall。
function executeToolCall(tc: { name: string; args?: Record<string, unknown> }): [string, boolean] {
  const name = tc.name || ''
  const args = tc.args || {}
  for (const t of WORKSPACE_TOOLS) {
    if (t.name === name) {
      try {
        const result = t.invoke(args)
        return [String(result), true]
      } catch (e) {
        return [`Error: ${(e as Error).message}`, false]
      }
    }
  }
  return [`Unknown tool: ${name}`, false]
}

export { setWorkspace, getWorkspace, WORKSPACE_TOOLS, executeToolCall, _resolve }
export type { ToolDef } from '../types'
