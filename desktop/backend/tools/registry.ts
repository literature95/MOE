// 工具注册表:统一汇编所有内置工具
// - 新 grep(rg 驱动)替换旧 grep
// - 新 glob(递归)替换旧 list_files
// - 新 read_file(多模态)替换旧 read_file
// - write_file/edit_file 在 workspace.ts 升级为异步版
// - 新增 web_fetch/web_search/bash/powershell
import { WORKSPACE_TOOLS, setWorkspace, getWorkspace, _resolve, type ToolDef } from './workspace'
import { grepTool } from './grep'
import { globTool } from './glob'
import { readFileTool } from './read-file'
import { webFetchTool } from './web-fetch'
import {
  browserListTool,
  browserClickTool,
  browserInputTool,
  browserScrollTool,
  browserExecTool,
} from './browser-tools'
import { webSearchTool } from './web-search'
import { openBrowserTool } from './open-browser'
import { bashTool } from './bash'
import { powershellTool } from './powershell'
import { GIT_TOOLS } from './git-tools'
import { notebookEditTool } from './notebook-edit'
import { screenshotTool } from './screenshot'
import { createTaskTools } from './tasks'
import { createCronTools } from './cron'
import { askUserTool } from './ask-user'
import { agentGetStatusTool, agentCancelTool } from './agent-tool'
import { MCP_STATIC_TOOLS } from './mcp'
import { syncSkillTools } from './skill-tool'
import { MEMDIR_TOOLS } from './memdir-tools'
import { PROJECT_MEMORY_TOOLS } from './project-memory-tools'
import { MISSION_TOOLS } from './mission-tools'
import { RESOURCE_TOOLS } from './resource-tools'
import { EXPERT_TOOLS } from './expert-tools'
import { OCR_TOOLS } from './ocr'

// 旧 grep/list_files/read_file 被新版同名替换,从旧数组剔除避免重复
const REPLACED_NAMES = new Set(['grep', 'list_files', 'read_file'])
const keptOldTools = WORKSPACE_TOOLS.filter((t) => !REPLACED_NAMES.has(t.name))

// Layer 2 并发/截断标志（见 TURN-BASED-LOOP.md §7.3）
const FLAGS: Record<string, { concurrent?: boolean; truncate?: 'head' | 'tail' | 'none' }> = {
  read_file: { concurrent: true, truncate: 'head' },
  grep: { concurrent: true, truncate: 'head' },
  glob: { concurrent: true, truncate: 'head' },
  web_fetch: { concurrent: true, truncate: 'head' },
  web_search: { concurrent: true, truncate: 'head' },
  open_browser: { concurrent: true, truncate: 'none' },
  write_file: { truncate: 'none' },
  edit_file: { truncate: 'none' },
  bash: { truncate: 'tail' },
  powershell: { truncate: 'tail' },
}

const baseTools: ToolDef[] = [
  readFileTool, // 多模态 + 分页
  grepTool, // rg 驱动,JS 兜底
  globTool, // 递归 glob + {ts,tsx}
  ...keptOldTools, // write_file, edit_file
  webFetchTool,
  webSearchTool,
  openBrowserTool, // 内置浏览器面板打开网页（T2.7 前置：通用展示工具）
  browserListTool, // 通用网页操作：分析页面元素
  browserClickTool, // 通用网页操作：点击
  browserInputTool, // 通用网页操作：输入文字
  browserScrollTool, // 通用网页操作：滚动
  browserExecTool, // 通用网页操作：执行任意 JS
  bashTool,
  powershellTool,
  ...GIT_TOOLS, // git_status/git_diff/git_log/git_commit（阶段 2）
  notebookEditTool, // .ipynb 编辑（阶段 2）
  screenshotTool, // 截屏（阶段 2）
  ...createTaskTools(), // task_create/get/list/update/stop（阶段 3）
  ...createCronTools(), // cron_create/list/delete（阶段 3）
  askUserTool, // 提问（阶段 3）
  agentGetStatusTool, // 后台 agent 状态（阶段 3）
  agentCancelTool, // 取消后台 agent（阶段 3）
  ...MCP_STATIC_TOOLS, // mcp_list_resources/mcp_read_resource（阶段 4）
  ...MEMDIR_TOOLS, // remember/forget/memories（T2.1 持久记忆库）
  ...PROJECT_MEMORY_TOOLS, // project_remember/project_recall/project_truth（项目层记忆）
  ...MISSION_TOOLS, // mission_create / mission_update / resource_request（自治专家）
  ...RESOURCE_TOOLS, // skill_manage / skill_install / mcp_install（资源自给）
  ...EXPERT_TOOLS, // expert_forge（按需构建专家 / 多专家协作）
  ...OCR_TOOLS, // ocr_status / ocr_image / ocr_kie / ocr_vqa（Xiaomi-OCR-0 本地识别）
]

// ===== 注册表（阶段 0）：动态注册 + 门控装配 =====

const registered = new Map<string, ToolDef>()

/** 动态注册工具（内置/MCP/插件共用入口） */
export function registerTool(tool: ToolDef): void {
  registered.set(tool.name, tool)
}

/** 反注册工具（MCP 断开/测试清理用） */
export function unregisterTool(name: string): void {
  registered.delete(name)
}

for (const t of baseTools) {
  registerTool({ ...t, ...FLAGS[t.name] })
}

/**
 * 实时装配：isEnabled 门控 + needsWorkspace 过滤。
 * workspace 缺省时取全局工作区（setWorkspace 设置）。
 * 动态注册（MCP）后调用即反映最新工具集。
 */
export function getAllTools(workspace?: string): ToolDef[] {
  // T1.6 技能工具懒同步：技能目录 mtime 变更自动注册/卸载 skill_<name> 工具
  syncSkillTools()
  const ws = workspace ?? getWorkspace() ?? undefined
  return [...registered.values()].filter(
    (t) => (t.isEnabled?.() ?? true) && (!t.needsWorkspace || !!ws)
  )
}

/** 兼容旧引用：模块加载时的注册表快照（无门控过滤） */
export const ALL_TOOLS: ToolDef[] = [...registered.values()]

/** 静态只读集推导：planSafe 或搜索类（供权限引擎合并） */
export function getReadonlyTools(tools: ToolDef[] = getAllTools()): Set<string> {
  return new Set(
    tools.filter((t) => t.planSafe || t.category === 'search').map((t) => t.name)
  )
}

/** plan 模式放行集推导 */
export function getPlanSafeTools(tools: ToolDef[] = getAllTools()): Set<string> {
  return new Set(tools.filter((t) => t.planSafe).map((t) => t.name))
}

/**
 * 生成工具描述文本(注入 system prompt 用)
 */
export function getToolDescriptions(tools: ToolDef[] = getAllTools()): string {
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
  for (const t of getAllTools()) {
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
