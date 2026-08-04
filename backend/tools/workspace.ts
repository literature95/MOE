// 工作区文件工具：照搬 backend/tools/workspace.py
// @tool 装饰器 → 普通函数 + JSON Schema parameters（供 OpenAI tools 字段使用）
import fs from 'fs'
import path from 'path'

let _workspaceRoot: string | null = null

function setWorkspace(p: string): void {
  _workspaceRoot = path.resolve(p)
  if (!fs.existsSync(_workspaceRoot)) {
    fs.mkdirSync(_workspaceRoot, { recursive: true })
  }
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

function readFile(args: { path: string }): string {
  return fs.readFileSync(_resolve(args.path), 'utf-8')
}

function writeFile(args: { path: string; content: string }): string {
  const full = _resolve(args.path)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, args.content, 'utf-8')
  return 'ok'
}

function editFile(args: { path: string; old: string; new: string }): string {
  const full = _resolve(args.path)
  const content = fs.readFileSync(full, 'utf-8')
  if (!content.includes(args.old)) {
    throw new Error(`Pattern not found in ${args.path}`)
  }
  fs.writeFileSync(full, content.replace(args.old, args.new), 'utf-8')
  return 'ok'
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

function grep(args: { pattern: string; include?: string }): string {
  const include = args.include || '*.py'
  if (_workspaceRoot === null) return '[]'
  const results: Array<{ file: string; line: number; content: string }> = []
  const files: string[] = []
  _rglob(_workspaceRoot, include, files)
  for (const f of files) {
    let content: string
    try {
      content = fs.readFileSync(f, 'utf-8')
    } catch (_e) {
      continue
    }
    const lines = content.split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].includes(args.pattern)) {
        results.push({
          file: path.relative(_workspaceRoot, f).replace(/\\/g, '/'),
          line: i + 1,
          content: lines[i].trim(),
        })
      }
    }
  }
  return JSON.stringify(results)
}

// ===== 工具定义 =====

interface ToolDef {
  name: string
  description: string
  parameters: Record<string, unknown>
  // 支持 async 工具(rg/shell/fetch);同步工具返回 string 仍兼容(await 非 Promise 无副作用)
  invoke: (
    args: Record<string, unknown>,
    signal?: AbortSignal,
    onPartial?: (chunk: string) => void
  ) => string | Promise<string>
  // Layer 2 扩展字段（全部可选，旧工具不改也能跑，见 TURN-BASED-LOOP.md §7）
  concurrent?: boolean
  truncate?: 'head' | 'tail' | 'none'
  checkPermissions?: (args: Record<string, unknown>) => 'allow' | 'ask' | 'deny'
  prepareArguments?: (args: Record<string, unknown>) => Record<string, unknown>
}

const WORKSPACE_TOOLS: ToolDef[] = [
  {
    name: 'read_file',
    description: 'Read a file from the workspace. path is relative to workspace root.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative path to the file' },
      },
      required: ['path'],
    },
    invoke: readFile as (args: Record<string, unknown>) => string,
  },
  {
    name: 'write_file',
    description: 'Write content to a file in the workspace. Creates parent directories if needed.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative path to the file' },
        content: { type: 'string', description: 'Content to write' },
      },
      required: ['path', 'content'],
    },
    invoke: writeFile as (args: Record<string, unknown>) => string,
  },
  {
    name: 'edit_file',
    description: "Replace 'old' text with 'new' text in a file in the workspace.",
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative path to the file' },
        old: { type: 'string', description: 'Text to find' },
        new: { type: 'string', description: 'Replacement text' },
      },
      required: ['path', 'old', 'new'],
    },
    invoke: editFile as (args: Record<string, unknown>) => string,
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
  {
    name: 'grep',
    description: 'Search for a pattern in workspace files matching include glob. Returns JSON array.',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Text pattern to search' },
        include: { type: 'string', description: 'File glob (default *.py)', default: '*.py' },
      },
      required: ['pattern'],
    },
    invoke: grep as (args: Record<string, unknown>) => string,
  },
]

// 同步版:仅迭代旧 5 个同步工具(read_file/write_file/edit_file/list_files/grep)。
// 异步工具(grep-rg/web/bash)走 registry.ts 的 async executeToolCall。
// 保留此函数供 test.ts 等同步测试使用,向后兼容。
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

export { setWorkspace, WORKSPACE_TOOLS, executeToolCall, _resolve }
export type { ToolDef }
