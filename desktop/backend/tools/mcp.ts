// MCP 管理器:配置加载(.moe/mcp.json) + 连接 + 动态注册 mcp-*-* 工具
// - 工具名: mcp-<server>-<tool>（用 - 分段；OpenAI 允许 -，且不会与 server/tool 内含的 _ 冲突）
//   注：server/tool 名内含的特殊字符（非字母数字 _-）统一转成 -
// - 权限: mcp-* 一律默认 ask(不在任何安全集),子代理不可见(category 'mcp' 被 agent-tool 过滤)
import * as fs from 'fs'
import * as path from 'path'
import { homedir } from 'os'
import { McpClient, type McpServerConfig } from './mcp-client'
import { registerTool } from './registry'
import type { ToolDef } from '../types'

const clients = new Map<string, McpClient>()
let ensurePromise: Promise<void> | null = null

const _MCP_PREFIX = 'mcp-'
const _MCP_SEP = '-'

function _mcpSafe(segment: string): string {
  // 字母数字 + _ + - 保留，其他字符转 -；限制长度避免超过 64 上限
  return segment.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 40)
}

export function mcpToolName(server: string, tool: string): string {
  return `${_MCP_PREFIX}${_mcpSafe(server)}${_MCP_SEP}${_mcpSafe(tool)}`
}

export function isMcpTool(name: string): boolean {
  return name.startsWith(_MCP_PREFIX)
}

/** mcp-<server>-<tool> → { server, tool }（按最右的 - 分隔符切开） */
export function parseMcpToolName(name: string): { server: string; tool: string } | null {
  if (!name.startsWith(_MCP_PREFIX)) return null
  const rest = name.slice(_MCP_PREFIX.length)
  const idx = rest.lastIndexOf(_MCP_SEP)
  if (idx <= 0 || idx >= rest.length - 1) return null
  // _mcpSafe 是单射吗？不是，但反向解析只需要拿到足够区分 server/tool 的 key 即可（与注册时的 name 一一对应）
  return { server: rest.slice(0, idx), tool: rest.slice(idx + 1) }
}

export function getMcpServerNames(): string[] {
  return [...clients.keys()]
}

/** 状态快照（管理 UI 用）：配置路径 + 已连接服务器 + 动态工具名 */
export function getMcpStatus(workspace?: string): {
  config_path: string | null
  servers: Array<{ name: string; connected: boolean; tools: string[] }>
} {
  const { getAllTools } = require('./registry') as typeof import('./registry')
  const toolsByServer = new Map<string, string[]>()
  for (const t of getAllTools()) {
    const p = parseMcpToolName(t.name)
    if (p) {
      const list = toolsByServer.get(p.server) ?? []
      list.push(t.name)
      toolsByServer.set(p.server, list)
    }
  }
  return {
    config_path: mcpConfigPath(workspace),
    servers: getMcpServerNames().map((name) => ({
      name,
      connected: getMcpServer(name)?.connected ?? false,
      tools: toolsByServer.get(name) ?? [],
    })),
  }
}

export function getMcpServer(name: string): McpClient | undefined {
  return clients.get(name)
}

export function mcpConfigPath(workspace?: string): string | null {
  const candidates = [
    workspace ? path.join(workspace, '.moe', 'mcp.json') : null,
    path.join(homedir(), '.moe-agent', 'mcp.json'),
  ]
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c
  }
  return null
}

async function loadServers(workspace?: string): Promise<Record<string, McpServerConfig>> {
  const cfgPath = mcpConfigPath(workspace)
  if (!cfgPath) return {}
  try {
    const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as { servers?: Record<string, McpServerConfig> }
    return (raw && raw.servers) || {}
  } catch {
    console.warn(`[mcp] 配置文件解析失败: ${cfgPath}`)
    return {}
  }
}

/** inputSchema(JSON Schema) → ToolDef.parameters(兼容 validateToolArguments 的 type/properties/required) */
function toParameters(inputSchema?: Record<string, unknown>): Record<string, unknown> {
  if (!inputSchema || typeof inputSchema !== 'object') {
    return { type: 'object', properties: {}, required: [] }
  }
  const props = (inputSchema.properties && typeof inputSchema.properties === 'object'
    ? inputSchema.properties
    : {}) as Record<string, unknown>
  const required = Array.isArray(inputSchema.required) ? (inputSchema.required as unknown[]) : []
  return {
    type: 'object',
    properties: props,
    required: required.filter((r): r is string => typeof r === 'string'),
  }
}

function registerServerTools(server: string, client: McpClient): Promise<string[]> {
  return client
    .listTools()
    .then((tools) => {
      const names: string[] = []
      for (const t of tools) {
        const def: ToolDef = {
          name: mcpToolName(server, t.name),
          description: `[MCP ${server}] ${t.description || t.name}`,
          category: 'mcp',
          parameters: toParameters(t.inputSchema),
          invoke: async (args) => {
            const res = await client.callTool(t.name, args ?? {})
            if (res.isError) throw new Error(res.content || `mcp ${server}/${t.name} 调用失败`)
            return res.content
          },
        }
        registerTool(def)
        names.push(def.name)
        console.log(`[mcp] 注册工具 ${def.name}`)
      }
      return names
    })
    .catch((e: Error) => {
      console.warn(`[mcp] ${server} tools/list 失败: ${e.message}`)
      return []
    })
}

/** 连接/重连一个 MCP server 并注册其工具，返回注册的工具名（mcp_install 用） */
export async function connectMcpServer(name: string, cfg: McpServerConfig): Promise<string[]> {
  const existing = clients.get(name)
  if (existing) {
    try {
      existing.close()
    } catch (_e) {
      /* 忽略 */
    }
    clients.delete(name)
  }
  const client = new McpClient(name, cfg)
  await client.start()
  clients.set(name, client)
  return await registerServerTools(name, client)
}

/** 断开并移除一个 MCP server，同时反注册它的全部工具（mcp_install remove 用） */
export function disconnectMcpServer(name: string): void {
  const c = clients.get(name)
  if (c) {
    try {
      c.close()
    } catch (_e) {
      /* 忽略 */
    }
    clients.delete(name)
  }
  const { getAllTools, unregisterTool } = require('./registry') as typeof import('./registry')
  const prefix = `${_MCP_PREFIX}${_mcpSafe(name)}${_MCP_SEP}`
  for (const t of getAllTools()) {
    if (t.name.startsWith(prefix)) unregisterTool(t.name)
  }
}

/** MCP 配置写入路径：workspace 作用域 → <workspace>/.moe/mcp.json；user 作用域 → ~/.moe-agent/mcp.json */
export function resolveMcpConfigPath(workspace: string | undefined, scope: 'workspace' | 'user'): string {
  if (scope === 'workspace') {
    if (!workspace) throw new Error('workspace 作用域需要当前工作区路径')
    return path.join(workspace, '.moe', 'mcp.json')
  }
  return path.join(homedir(), '.moe-agent', 'mcp.json')
}

/** 幂等:每个进程只执行一次(测试可注入 workspace 定位配置) */
export async function ensureMcp(workspace?: string): Promise<void> {
  if (ensurePromise) return ensurePromise
  ensurePromise = (async () => {
    const servers = await loadServers(workspace)
    const entries = Object.entries(servers)
    if (entries.length === 0) return
    await Promise.all(
      entries.map(async ([name, cfg]) => {
        if (!cfg || typeof cfg.command !== 'string' || !cfg.command) return
        try {
          const client = new McpClient(name, cfg)
          await client.start()
          clients.set(name, client)
          registerServerTools(name, client)
        } catch (e) {
          console.warn(`[mcp] server ${name} 连接失败: ${(e as Error).message}`)
        }
      })
    )
  })()
  return ensurePromise
}

/** 供测试注入外部客户端后注册工具 */
export function registerExternalServer(name: string, client: McpClient): void {
  clients.set(name, client)
  registerServerTools(name, client)
}

/** 轮询等待 server 的 N 个工具注册完成（registerServerTools 异步） */
export async function waitForMcpTools(server: string, count: number, timeoutMs = 8000): Promise<void> {
  const { getAllTools } = await import('./registry')
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const hit = getAllTools().filter((t) => t.name.startsWith(`${_MCP_PREFIX}${_mcpSafe(server)}${_MCP_SEP}`)).length
    if (hit >= count) return
    if (Date.now() > deadline) throw new Error(`MCP server ${server} 工具注册超时(已注册 ${hit}/${count})`)
    await new Promise((r) => setTimeout(r, 100))
  }
}

export function resetMcpForTest(): void {
  for (const c of clients.values()) c.close()
  clients.clear()
  ensurePromise = null
  const { getAllTools, unregisterTool } = require('./registry') as typeof import('./registry')
  for (const t of getAllTools()) {
    if (isMcpTool(t.name)) unregisterTool(t.name)
  }
}

// ===== 静态工具:资源管理(默认 ask) =====

const mcpListResourcesTool: ToolDef = {
  name: 'mcp_list_resources',
  description: '列出已连接 MCP 服务器暴露的 resources，可用 server 过滤',
  category: 'mcp',
  parameters: {
    type: 'object',
    properties: { server: { type: 'string', description: '可选的 MCP 服务器名，缺省列出全部' } },
    required: [],
  },
  invoke: async (args) => {
    const server = (args as { server?: string }).server
    const targets = server
      ? [clients.get(server)].filter(Boolean) as McpClient[]
      : [...clients.values()]
    if (targets.length === 0) return '未连接任何 MCP 服务器'
    const lines: string[] = []
    for (const c of targets) {
      try {
        const rs = await c.listResources()
        lines.push(`# ${c.name}${rs.length === 0 ? '（无资源）' : ''}`)
        for (const r of rs) {
          lines.push(`- ${r.uri}${r.name ? ` (${r.name})` : ''}${r.description ? ` — ${r.description}` : ''}`)
        }
      } catch (e) {
        lines.push(`# ${c.name}（错误: ${(e as Error).message}）`)
      }
    }
    return lines.join('\n')
  },
}

const mcpReadResourceTool: ToolDef = {
  name: 'mcp_read_resource',
  description: '读取 MCP 服务器的指定 resource 内容',
  category: 'mcp',
  parameters: {
    type: 'object',
    properties: {
      server: { type: 'string', description: 'MCP 服务器名' },
      uri: { type: 'string', description: 'resource URI' },
    },
    required: ['server', 'uri'],
  },
  invoke: async (args) => {
    const { server, uri } = args as { server?: string; uri?: string }
    if (!server) throw new Error('server 必填')
    if (!uri) throw new Error('uri 必填')
    const client = clients.get(server)
    if (!client) throw new Error(`MCP 服务器 ${server} 未连接`)
    return await client.readResource(uri)
  },
}

export const MCP_STATIC_TOOLS: ToolDef[] = [mcpListResourcesTool, mcpReadResourceTool]
