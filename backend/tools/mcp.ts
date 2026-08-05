// MCP 管理器:配置加载(.moe/mcp.json) + 连接 + 动态注册 mcp__* 工具
// - 工具名: mcp__<server>__<tool>
// - 权限: mcp__* 一律默认 ask(不在任何安全集),子代理不可见(category 'mcp' 被 agent-tool 过滤)
import * as fs from 'fs'
import * as path from 'path'
import { homedir } from 'os'
import { McpClient, type McpServerConfig } from './mcp-client'
import { registerTool } from './registry'
import type { ToolDef } from '../types'

const clients = new Map<string, McpClient>()
let ensurePromise: Promise<void> | null = null

export function mcpToolName(server: string, tool: string): string {
  return `mcp__${server}__${tool}`
}

export function isMcpTool(name: string): boolean {
  return name.startsWith('mcp__')
}

/** mcp__<server>__<tool> → { server, tool }（server 名可含 __） */
export function parseMcpToolName(name: string): { server: string; tool: string } | null {
  if (!name.startsWith('mcp__')) return null
  const rest = name.slice(5)
  const idx = rest.lastIndexOf('__')
  if (idx <= 0 || idx >= rest.length - 2) return null
  return { server: rest.slice(0, idx), tool: rest.slice(idx + 2) }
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

function registerServerTools(server: string, client: McpClient): void {
  client
    .listTools()
    .then((tools) => {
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
        console.log(`[mcp] 注册工具 ${def.name}`)
      }
    })
    .catch((e: Error) => console.warn(`[mcp] ${server} tools/list 失败: ${e.message}`))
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
    const hit = getAllTools().filter((t) => t.name.startsWith(`mcp__${server}__`)).length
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
