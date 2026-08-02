import { type Choice, type Message } from './store'

const BASE = 'http://127.0.0.1:8720'

// ============ 共享数据类型 ============

export interface Skill {
  name: string
  description: string
  instructions?: string
  triggers?: string[]
  tools?: string[]
  model?: string
  category?: string
}

// 文件树节点（后端不返回 path，由前端按展开层级拼接）
export interface TreeNode {
  name: string
  type: 'file' | 'dir'
  path?: string
  size?: number
  children?: TreeNode[]
  hasChildren?: boolean
}

// 文件搜索结果（文件名搜索 / 内容搜索）
export interface FileSearchResult {
  name?: string
  path: string
  line?: number
  content?: string
  type?: string
}

// 历史会话信息
export interface SessionInfo {
  id: string
  size?: number
  updated_at?: string
  turn_count?: number
}

// 模型提供商信息
export interface ProviderInfo {
  name?: string
  base_url: string
  default_model?: string
  capabilities?: string[]
  category?: string
  icon?: string
}

// Token 用量统计
export interface UsageInfo {
  by_model?: Record<string, number>
  by_provider?: Record<string, number>
  total_tokens?: number
  total_requests?: number
  total_prompt_tokens?: number
  total_completion_tokens?: number
  percent?: number
  used_bytes?: number
  capacity_bytes?: number
}

// 网页内容块（/api/web/fetch 返回的语义化块）
export interface WebBlock {
  tag: string
  text: string
}

// SSE 流式聊天事件（判别式联合，消费端通过 event.type 自动收窄）
export type ChatStreamEvent =
  | { type: 'token'; content: string }
  | { type: 'choices'; choices: Choice[] }
  | { type: 'tool_start'; name: string; args?: Record<string, unknown> }
  | { type: 'tool_end'; result?: string; ok?: boolean }
  | { type: 'session'; session_id: string }
  | { type: 'error'; message: string }

// ============ 通用请求 ============

async function fetchWithRetry(input: string, init?: RequestInit, retries = 2) {
  for (let i = 0; i <= retries; i++) {
    try {
      const res = await fetch(input, init)
      if (!res.ok) {
        const text = await res.text().catch(() => '')
        throw new Error(`HTTP ${res.status}: ${text || res.statusText}`)
      }
      return res
    } catch (e) {
      if (e instanceof Error && e.name === 'AbortError') throw e
      if (i < retries) {
        console.warn(`[api] ${input} network error, retry ${i + 1}/${retries}:`, e)
        await new Promise((r) => setTimeout(r, 1000 * (i + 1)))
        continue
      }
      throw e
    }
  }
  throw new Error('unreachable')
}

export async function checkHealth(): Promise<boolean> {
  try {
    const res = await fetchWithRetry(`${BASE}/api/health`)
    const data = await res.json()
    return data.status === 'ok'
  } catch {
    return false
  }
}

export async function testConnection(config: {
  provider: string
  base_url: string
  api_key: string
  model: string
}): Promise<{ ok: boolean; model?: string; error?: string; latency_ms?: number }> {
  const res = await fetchWithRetry(`${BASE}/api/test`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(config),
  })
  return res.json()
}

// ============ 技能 ============

export async function fetchSkills(): Promise<Skill[]> {
  const res = await fetchWithRetry(`${BASE}/api/skills`)
  return res.json().then((data: { skills?: Skill[] }) => data.skills || [])
}

// ============ 工作区文件 ============

export async function fetchFileTree(wsPath: string): Promise<TreeNode[]> {
  const res = await fetchWithRetry(
    `${BASE}/api/workspace/tree?ws_path=${encodeURIComponent(wsPath)}`
  )
  return res.json().then((data: { tree?: TreeNode[] }) => data.tree || [])
}

export async function fetchSubTree(wsPath: string, dirPath: string): Promise<TreeNode[]> {
  const res = await fetchWithRetry(
    `${BASE}/api/workspace/subtree?ws_path=${encodeURIComponent(wsPath)}&dir_path=${encodeURIComponent(dirPath)}`
  )
  return res.json().then((data: { tree?: TreeNode[] }) => data.tree || [])
}

export async function searchWorkspace(
  wsPath: string,
  query: string,
  limit = 50
): Promise<FileSearchResult[]> {
  const res = await fetchWithRetry(
    `${BASE}/api/workspace/search?ws_path=${encodeURIComponent(wsPath)}&q=${encodeURIComponent(query)}&limit=${limit}`
  )
  return res.json().then((data: { results?: FileSearchResult[] }) => data.results || [])
}

export async function searchWorkspaceContent(
  wsPath: string,
  query: string,
  limit = 50
): Promise<FileSearchResult[]> {
  const res = await fetchWithRetry(
    `${BASE}/api/workspace/search-content?ws_path=${encodeURIComponent(wsPath)}&q=${encodeURIComponent(query)}&limit=${limit}`
  )
  return res.json().then((data: { results?: FileSearchResult[] }) => data.results || [])
}

export async function fetchFileContent(wsPath: string, path: string): Promise<string> {
  const res = await fetchWithRetry(
    `${BASE}/api/workspace/read?ws_path=${encodeURIComponent(wsPath)}&file_path=${encodeURIComponent(path)}`
  )
  const data: { content?: string; error?: string } = await res.json()
  if (data.error) throw new Error(data.error)
  return data.content || ''
}

export async function saveFileContent(
  wsPath: string,
  path: string,
  content: string
): Promise<void> {
  const res = await fetchWithRetry(`${BASE}/api/workspace/write`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ws_path: wsPath, file_path: path, content }),
  })
  const data: { ok?: boolean; error?: string } = await res.json()
  if (!data.ok) throw new Error(data.error || '写入失败')
}

// ============ 模型 ============

export async function fetchProviders(): Promise<Record<string, ProviderInfo>> {
  const res = await fetchWithRetry(`${BASE}/api/models/providers`)
  return res
    .json()
    .then((data: { providers?: Record<string, ProviderInfo> }) => data.providers || {})
}

export async function fetchUsage(): Promise<UsageInfo> {
  const res = await fetchWithRetry(`${BASE}/api/models/usage`)
  return res.json()
}

// ============ 会话与记忆 ============

export async function fetchMessages(sessionId: string): Promise<Message[]> {
  const res = await fetchWithRetry(
    `${BASE}/api/messages?session_id=${encodeURIComponent(sessionId)}`
  )
  return res.json().then((data: { messages?: Message[] }) => data.messages || [])
}

export async function fetchSessions(): Promise<SessionInfo[]> {
  const res = await fetchWithRetry(`${BASE}/api/sessions`)
  return res.json().then((data: { sessions?: SessionInfo[] }) => data.sessions || [])
}

export async function fetchMemoryUsage(sessionId?: string): Promise<{
  used_bytes: number
  capacity_bytes: number
  percent: number
  turn_count?: number
}> {
  // 后端 /api/memory/usage 接受可选 session_id 查询参数，按会话统计用量
  const url = sessionId
    ? `${BASE}/api/memory/usage?session_id=${encodeURIComponent(sessionId)}`
    : `${BASE}/api/memory/usage`
  const res = await fetchWithRetry(url)
  return res.json()
}

// ============ 网页抓取 ============

export async function webFetchContent(url: string): Promise<{
  title: string
  content: string
  blocks?: WebBlock[]
  error?: string
}> {
  const res = await fetchWithRetry(`${BASE}/api/web/fetch?url=${encodeURIComponent(url)}`)
  return res.json()
}

// ============ 持久化配置 / 角色（后端磁盘，origin 无关）============

export async function fetchConfig(): Promise<Record<string, unknown>> {
  const res = await fetchWithRetry(`${BASE}/api/config`)
  return res.json()
}

export async function saveConfig(config: Record<string, unknown>): Promise<void> {
  await fetchWithRetry(`${BASE}/api/config`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(config),
    // keepalive：页面卸载时（flushRemoteSave 触发）请求仍能发出，避免丢写
    keepalive: true,
  })
}

// 字段级合并写入：body 为 partial config，后端按「标量覆盖 / models 按 id upsert / 数组整表替换」合并
// 用于 setConfig 的增量持久化，避免整体 PUT 并发覆盖丢字段
export async function patchConfig(patch: Record<string, unknown>): Promise<void> {
  await fetchWithRetry(`${BASE}/api/config`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
    keepalive: true,
  })
}

export interface RoleData {
  id: string
  name: string
  avatar: string
  prompt: string
  skills: string[]
  modelId?: string
  temperature?: number
  builtIn?: boolean
}

export async function fetchRoles(): Promise<RoleData[]> {
  const res = await fetchWithRetry(`${BASE}/api/roles`)
  return res.json().then((data: { roles?: RoleData[] }) => data.roles || [])
}

export async function saveRoles(roles: RoleData[]): Promise<void> {
  await fetchWithRetry(`${BASE}/api/roles`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ roles }),
  })
}

// ============ 流式聊天 ============

export async function* chatStream(
  body: {
    message: string
    session_id: string
    config: Record<string, unknown>
  },
  signal?: AbortSignal
): AsyncGenerator<ChatStreamEvent> {
  const res = await fetchWithRetry(
    `${BASE}/api/chat`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    },
    0 // 流式请求不重试，避免重复消费
  )
  const reader = res.body?.getReader()
  if (!reader) throw new Error('Response body is not readable')
  const decoder = new TextDecoder()
  let buffer = ''
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    const lines = buffer.split('\n')
    buffer = lines.pop() || ''
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed.startsWith('data: ')) continue
      try {
        yield JSON.parse(trimmed.slice(6)) as ChatStreamEvent
      } catch {
        // 忽略解析失败的行
      }
    }
  }
}
