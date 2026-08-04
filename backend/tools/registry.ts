// 工具注册表:统一汇编所有内置工具
// - 新 grep(rg 驱动)替换旧 grep
// - 新 glob(递归)替换旧 list_files
// - 保留 read_file/write_file/edit_file(原有,已验证可用)
// - 新增 web_fetch/web_search/bash/powershell
import { WORKSPACE_TOOLS, setWorkspace, _resolve, type ToolDef } from './workspace'
import { grepTool } from './grep'
import { globTool } from './glob'
import { webFetchTool } from './web-fetch'
import { webSearchTool } from './web-search'
import { bashTool } from './bash'
import { powershellTool } from './powershell'

// 旧 grep/list_files 被新版同名替换,从旧数组剔除避免重复
const REPLACED_NAMES = new Set(['grep', 'list_files'])
const keptOldTools = WORKSPACE_TOOLS.filter((t) => !REPLACED_NAMES.has(t.name))

// Layer 2 并发/截断标志（见 TURN-BASED-LOOP.md §7.3）
const FLAGS: Record<string, { concurrent?: boolean; truncate?: 'head' | 'tail' | 'none' }> = {
  read_file: { concurrent: true, truncate: 'head' },
  grep: { concurrent: true, truncate: 'head' },
  glob: { concurrent: true, truncate: 'head' },
  web_fetch: { concurrent: true, truncate: 'head' },
  web_search: { concurrent: true, truncate: 'head' },
  write_file: { truncate: 'none' },
  edit_file: { truncate: 'none' },
  bash: { truncate: 'tail' },
  powershell: { truncate: 'tail' },
}

const baseTools: ToolDef[] = [
  grepTool, // rg 驱动,JS 兜底
  globTool, // 递归 glob + {ts,tsx}
  ...keptOldTools, // read_file, write_file, edit_file
  webFetchTool,
  webSearchTool,
  bashTool,
  powershellTool,
]

export const ALL_TOOLS: ToolDef[] = baseTools.map((t) => ({ ...t, ...FLAGS[t.name] }))

/**
 * 生成工具描述文本(注入 system prompt 用)
 */
export function getToolDescriptions(tools: ToolDef[] = ALL_TOOLS): string {
  return tools.map((t) => `- \`${t.name}\`: ${t.description}`).join('\n')
}

/**
 * async dispatch:按 name 查找工具并 await invoke。
 * 覆盖 workspace.ts 的同步 executeToolCall(后者仅迭代旧 5 工具,保留作向后兼容)。
 */
export async function executeToolCall(tc: {
  name: string
  args?: Record<string, unknown>
}): Promise<[string, boolean]> {
  const name = tc.name || ''
  const args = tc.args || {}
  for (const t of ALL_TOOLS) {
    if (t.name === name) {
      try {
        const result = await t.invoke(args)
        return [String(result), true]
      } catch (e) {
        return [`Error: ${(e as Error).message}`, false]
      }
    }
  }
  return [`Unknown tool: ${name}`, false]
}

export { setWorkspace, _resolve }
export type { ToolDef }
