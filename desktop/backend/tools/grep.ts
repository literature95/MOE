// grep 工具:ripgrep 驱动,rg 不可用时降级到 JS 实现
// 从 backend/tools/GrepTool/GrepTool.ts 抽取核心逻辑,丢弃 zod/权限/UI/AppState 框架
// 设计原则:功能第一(rg 全功能) → 可调用第二(JS 兜底保证永远能用)
// 阶段 1 参数: -A/-B/-C/context/offset/type 对齐 rg
import { spawn } from 'child_process'
import fs from 'fs'
import path from 'path'
import { _resolve, type ToolDef } from './workspace'

const VCS_EXCLUDE = ['.git', '.svn', '.hg', '.bzr', '.jj', '.sl']
const DEFAULT_HEAD_LIMIT = 250
const MAX_RG_OUTPUT = 20 * 1024 * 1024 // 20MB cap on rg stdout

// --type 语言 → glob 映射（JS 兜底用；rg 原生支持）
const TYPE_GLOBS: Record<string, string[]> = {
  ts: ['*.ts', '*.tsx', '*.mts', '*.cts'],
  js: ['*.js', '*.jsx', '*.mjs', '*.cjs'],
  py: ['*.py', '*.pyi'],
  python: ['*.py', '*.pyi'],
  json: ['*.json'],
  md: ['*.md', '*.markdown'],
  markdown: ['*.md', '*.markdown'],
  rust: ['*.rs'],
  go: ['*.go'],
  java: ['*.java'],
  c: ['*.c', '*.h'],
  cpp: ['*.cpp', '*.hpp', '*.cc', '*.cxx', '*.h'],
  csharp: ['*.cs'],
  ruby: ['*.rb'],
  php: ['*.php'],
  html: ['*.html', '*.htm'],
  css: ['*.css'],
  sh: ['*.sh', '*.bash'],
  sql: ['*.sql'],
  yaml: ['*.yaml', '*.yml'],
  toml: ['*.toml'],
  xml: ['*.xml'],
  vue: ['*.vue'],
  svelte: ['*.svelte'],
}

/**
 * spawn rg,返回 stdout 行数组。rg 不存在时抛 ENOENT 触发降级。
 */
function spawnRg(args: string[], cwd: string): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const child = spawn('rg', args, { cwd })
    let out = ''
    let err = ''
    child.stdout.on('data', (d: Buffer) => {
      if (out.length < MAX_RG_OUTPUT) out += d
    })
    child.stderr.on('data', (d: Buffer) => {
      if (err.length < 4096) err += d
    })
    child.on('error', (e) => {
      const code = (e as NodeJS.ErrnoException).code
      reject(code === 'ENOENT' ? new Error('rg_not_found') : e)
    })
    child.on('close', (code) => {
      // rg exit: 0=有匹配, 1=无匹配, 2=错误
      if (code === 0 || code === 1) resolve(out.split('\n').filter(Boolean))
      else reject(new Error(err || `rg exit ${code}`))
    })
  })
}

/**
 * JS 降级实现:递归读文件 + 正则匹配。无 rg 时保证基本功能可用。
 */
function grepJs(
  pattern: string,
  root: string,
  opts: {
    glob?: string
    caseInsensitive?: boolean
    mode: string
    headLimit: number
    offset: number
    context?: number
    type?: string
  }
): { lines: string[]; filenames: string[]; counts: Array<{ file: string; count: number }> } {
  const { glob, caseInsensitive, mode, headLimit, offset, context, type } = opts
  const re = new RegExp(pattern, caseInsensitive ? 'i' : '')
  const typeGlobs = type ? TYPE_GLOBS[type] : undefined
  const files: string[] = []
  const collect = (dir: string): void => {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch (_e) {
      return
    }
    for (const e of entries) {
      if (VCS_EXCLUDE.includes(e.name) || e.name.startsWith('node_modules')) continue
      const full = path.join(dir, e.name)
      if (e.isDirectory()) collect(full)
      else if (e.isFile()) {
        const nameOk = (!glob || _matchGlob(e.name, glob)) && (!typeGlobs || typeGlobs.some((g) => _matchGlob(e.name, g)))
        if (nameOk) files.push(full)
      }
    }
  }
  collect(root)

  const matchedFiles: string[] = []
  const contentLines: string[] = []
  const counts: Array<{ file: string; count: number }> = []
  const ctx = context && context > 0 ? context : 0
  let skipped = 0
  for (const f of files) {
    let content: string
    try {
      content = fs.readFileSync(f, 'utf-8')
    } catch (_e) {
      continue
    }
    const lines = content.split(/\r?\n/)
    let fileMatches = 0
    const relFile = path.relative(root, f).replace(/\\/g, '/')
    for (let i = 0; i < lines.length; i++) {
      if (!re.test(lines[i])) continue
      fileMatches++
      if (mode === 'content') {
        if (skipped < offset) {
          skipped++
          continue
        }
        if (contentLines.length >= headLimit) return { lines: contentLines, filenames: matchedFiles, counts }
        if (ctx > 0) {
          const from = Math.max(0, i - ctx)
          const to = Math.min(lines.length, i + ctx + 1)
          for (let k = from; k < to; k++) {
            const marker = k === i ? ':' : k < i ? '-' : '+'
            contentLines.push(`${relFile}:${k + 1}${marker}${lines[k]}`)
          }
        } else {
          contentLines.push(`${relFile}:${i + 1}:${lines[i]}`)
        }
      }
    }
    if (fileMatches > 0) {
      matchedFiles.push(relFile)
      counts.push({ file: relFile, count: fileMatches })
    }
    if (contentLines.length >= headLimit) break
  }
  const sliced = mode === 'count' ? counts.slice(offset, offset + headLimit) : matchedFiles.slice(offset, offset + headLimit)
  return {
    lines: contentLines.slice(0, headLimit),
    filenames: sliced.map((s) => (typeof s === 'string' ? s : s.file)),
    counts: mode === 'count' ? sliced as Array<{ file: string; count: number }> : counts.slice(0, headLimit),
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

export const grepTool: ToolDef = {
  name: 'grep',
  description:
    '在文件内容中搜索正则(ripgrep 驱动;rg 不可用时降级 JS)。支持 content/files_with_matches/count 三种输出模式、上下文(-A/-B/-C)、偏移(offset)、语言过滤(type)。',
  parameters: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: '正则表达式' },
      path: {
        type: 'string',
        description: '搜索路径(相对工作区根),默认整个工作区',
      },
      glob: { type: 'string', description: '文件名过滤,如 *.ts 或 *.{ts,tsx}' },
      type: { type: 'string', description: '语言过滤(rg --type),如 ts/js/py/rust/json/md' },
      output_mode: {
        type: 'string',
        enum: ['content', 'files_with_matches', 'count'],
        description: 'content=显示匹配行(带上下文);files_with_matches=仅文件名;count=计数',
        default: 'files_with_matches',
      },
      '-i': { type: 'boolean', description: '忽略大小写' },
      '-n': { type: 'boolean', description: 'content 模式显示行号', default: true },
      '-A': { type: 'number', description: '匹配行后附带 N 行上下文' },
      '-B': { type: 'number', description: '匹配行前附带 N 行上下文' },
      '-C': { type: 'number', description: '匹配行前后各附带 N 行上下文' },
      context: {
        type: 'number',
        description: '等同 -C:匹配行前后各附带 N 行上下文',
      },
      offset: {
        type: 'number',
        description: '跳过前 N 条结果(与 head_limit 组合分页),默认 0',
        default: 0,
      },
      head_limit: {
        type: 'number',
        description: '结果上限,默认 250;传 0 表示不限(慎用)',
        default: 250,
      },
    },
    required: ['pattern'],
  },
  category: 'search',
  planSafe: true,
  needsWorkspace: true,
  concurrent: true,
  truncate: 'head',
  async invoke(args) {
    const pattern = String(args.pattern || '')
    if (!pattern) throw new Error('pattern is required')
    const root = args.path ? _resolve(String(args.path)) : _resolve('.')
    const glob = args.glob ? String(args.glob) : undefined
    const mode = (args.output_mode as string) || 'files_with_matches'
    const caseInsensitive = args['-i'] === true
    const showLineNumbers = args['-n'] !== false
    const headLimit = (args.head_limit as number) ?? DEFAULT_HEAD_LIMIT
    const offset = Math.max((args.offset as number) ?? 0, 0)
    const type = args.type ? String(args.type) : undefined
    const ctx = (args['-C'] as number) ?? (args.context as number)
    const ctxBefore = (args['-B'] as number) ?? ctx ?? 0
    const ctxAfter = (args['-A'] as number) ?? ctx ?? 0

    // ===== rg 路径 =====
    const rgArgs = ['--hidden', '--max-columns', '500', '--no-config']
    for (const d of VCS_EXCLUDE) rgArgs.push('--glob', `!${d}`)
    if (caseInsensitive) rgArgs.push('-i')
    if (ctxBefore > 0) rgArgs.push('-B', String(ctxBefore))
    if (ctxAfter > 0) rgArgs.push('-A', String(ctxAfter))
    if (mode === 'content') {
      if (showLineNumbers) rgArgs.push('-n')
    } else if (mode === 'count') {
      rgArgs.push('-c')
    } else {
      rgArgs.push('-l')
    }
    if (pattern.startsWith('-')) rgArgs.push('-e', pattern)
    else rgArgs.push(pattern)
    if (glob) rgArgs.push('--glob', glob)
    if (type) rgArgs.push('--type', type)

    // 关键:rg 必须用绝对路径参数,不能用 cwd 模式(Windows 下 Node spawn cwd 不生效,rg 会挂起)
    rgArgs.push(root)

    let rgResults: string[]
    try {
      rgResults = await spawnRg(rgArgs, root)
    } catch (e) {
      if ((e as Error).message !== 'rg_not_found') throw e
      // ===== JS 降级 =====
      console.warn('[tool:grep] rg not found, falling back to JS implementation')
      const js = grepJs(pattern, root, {
        glob,
        caseInsensitive,
        mode,
        headLimit,
        offset,
        context: Math.max(ctxBefore, ctxAfter),
        type,
      })
      if (mode === 'content') return js.lines.join('\n') || 'No matches found'
      if (mode === 'count') {
        return js.counts.map((c) => `${c.file}:${c.count}`).join('\n') || 'No matches found'
      }
      return `Found ${js.filenames.length} file(s)\n${js.filenames.join('\n')}`
    }

    const limit = headLimit === 0 ? rgResults.length : headLimit
    const sliced = rgResults.slice(offset, offset + limit)
    const truncated =
      rgResults.length > offset + limit ? `\n\n[truncated: ${limit}/${rgResults.length - offset}]` : ''

    if (mode === 'content') return sliced.join('\n') + truncated
    if (mode === 'count') return sliced.join('\n') + truncated
    return `Found ${sliced.length} file(s)\n${sliced.join('\n')}${truncated}`
  },
}
