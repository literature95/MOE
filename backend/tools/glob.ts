// glob 工具:按文件名模式匹配工作区内文件,返回相对路径列表
// 替换原 workspace.ts 的 list_files(仅支持单层 name 匹配),改为递归 + 完整 glob
import fs from 'fs'
import path from 'path'
import { _resolve, type ToolDef } from './workspace'

const VCS_EXCLUDE = ['.git', '.svn', '.hg', '.bzr', '.jj', '.sl']
const DEFAULT_LIMIT = 250

function _matchGlob(name: string, pattern: string): boolean {
  if (pattern === '*' || pattern === '**') return true
  // 支持 {ts,tsx} 形式
  const expand = (p: string): string[] => {
    const m = p.match(/^(.*)\{([^}]+)\}(.*)$/)
    if (!m) return [p]
    const [, pre, opts, post] = m
    return opts.split(',').flatMap((o) => expand(`${pre}${o.trim()}${post}`))
  }
  return expand(pattern).some((p) => {
    const re = new RegExp(
      '^' +
        p
          .replace(/[.+^${}()|[\]\\]/g, '\\$&')
          .replace(/\*/g, '.*')
          .replace(/\?/g, '.') +
        '$'
    )
    return re.test(name)
  })
}

export const globTool: ToolDef = {
  name: 'glob',
  description:
    '按文件名 glob 模式递归查找工作区内文件,返回相对路径 JSON 数组。支持 {ts,tsx} 形式。',
  parameters: {
    type: 'object',
    properties: {
      pattern: {
        type: 'string',
        description: '文件名 glob,如 *.ts、*.{ts,tsx}、**/*.py。默认 *',
        default: '*',
      },
      path: { type: 'string', description: '搜索起始目录(相对工作区根),默认工作区根' },
      limit: {
        type: 'number',
        description: '结果上限,默认 250',
        default: 250,
      },
    },
  },
  async invoke(args) {
    const pattern = String(args.pattern || '*')
    const root = args.path ? _resolve(String(args.path)) : _resolve('.')
    const limit = (args.limit as number) ?? DEFAULT_LIMIT
    const results: string[] = []

    const walk = (dir: string): void => {
      if (results.length >= limit) return
      let entries: fs.Dirent[]
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true })
      } catch (_e) {
        return
      }
      for (const e of entries) {
        if (VCS_EXCLUDE.includes(e.name) || e.name === 'node_modules') continue
        const full = path.join(dir, e.name)
        if (e.isDirectory()) {
          walk(full)
        } else if (e.isFile() && _matchGlob(e.name, pattern)) {
          results.push(path.relative(_resolve('.'), full).replace(/\\/g, '/'))
          if (results.length >= limit) return
        }
      }
    }
    walk(root)

    const truncated = results.length >= limit ? `\n\n[truncated at ${limit}]` : ''
    return JSON.stringify(results) + truncated
  },
}
