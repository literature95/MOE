import { type Choice, type Message } from './store'

const BASE = 'http://127.0.0.1:8720'

// ============ 共享数据类型 ============

export interface Skill {
  name: string
  description: string
  triggers?: string[]
  tools?: string[]
  model?: string
  category?: string
}

// 文件树节点
export interface TreeNode {
  name: string
  type: 'file' | 'dir'
  path: string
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
  total_tokens?: number
  total_requests?: number
  percent?: number
  used_bytes?: number
  capacity_bytes?: number
}

// SSE 流式聊天事件（判别式联合，消费端通过 event.type 自动收窄）
export type ChatStreamEvent =
  | { type: 'token'; content: string }
  | { type: 'choices'; choices: Choice[] }
  | { type: 'tool_start'; name: string; args?: Record<string, unknown> }
  | { type: 'tool_end'; result?: string; ok?: boolean }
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
}): Promise<{ ok: boolean; message: string; error?: string; latency_ms?: number }> {
  const res = await fetchWithRetry(`${BASE}/api/models/test`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(config),
  })
  return res.json()
}

// ============ 技能 ============

export async function fetchSkills(): Promise<Skill[]> {
  const res = await fetchWithRetry(`${BASE}/api/skills`)
  return res.json()
}

// ============ 工作区文件 ============

export async function fetchFileTree(wsPath: string): Promise<TreeNode[]> {
  const res = await fetchWithRetry(`${BASE}/api/workspace/tree?ws=${encodeURIComponent(wsPath)}`)
  return res.json()
}

export async function fetchSubTree(wsPath: string, dirPath: string): Promise<TreeNode[]> {
  const res = await fetchWithRetry(
    `${BASE}/api/workspace/subtree?ws=${encodeURIComponent(wsPath)}&path=${encodeURIComponent(dirPath)}`
  )
  return res.json()
}

export async function searchWorkspace(
  wsPath: string,
  query: string,
  limit = 50
): Promise<FileSearchResult[]> {
  const res = await fetchWithRetry(
    `${BASE}/api/workspace/search?ws=${encodeURIComponent(wsPath)}&q=${encodeURIComponent(query)}&limit=${limit}`
  )
  return res.json()
}

export async function searchWorkspaceContent(
  wsPath: string,
  query: string,
  limit = 50
): Promise<FileSearchResult[]> {
  const res = await fetchWithRetry(
    `${BASE}/api/workspace/search-content?ws=${encodeURIComponent(wsPath)}&q=${encodeURIComponent(query)}&limit=${limit}`
  )
  return res.json()
}

export async function fetchFileContent(wsPath: string, path: string): Promise<string> {
  const res = await fetchWithRetry(
    `${BASE}/api/workspace/file?ws=${encodeURIComponent(wsPath)}&path=${encodeURIComponent(path)}`
  )
  return res.text()
}

export async function saveFileContent(
  wsPath: string,
  path: string,
  content: string
): Promise<void> {
  await fetchWithRetry(`${BASE}/api/workspace/file`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ws: wsPath, path, content }),
  })
}

// ============ 模型 ============

export async function fetchProviders(): Promise<Record<string, ProviderInfo>> {
  const res = await fetchWithRetry(`${BASE}/api/providers`)
  return res.json()
}

export async function fetchUsage(): Promise<UsageInfo> {
  const res = await fetchWithRetry(`${BASE}/api/usage`)
  return res.json()
}

// ============ 会话与记忆 ============

export async function fetchMessages(sessionId: string): Promise<Message[]> {
  const res = await fetchWithRetry(`${BASE}/api/sessions/${sessionId}`)
  return res.json().then((data: { messages?: Message[] }) => data.messages || [])
}

export async function fetchSessions(): Promise<SessionInfo[]> {
  const res = await fetchWithRetry(`${BASE}/api/sessions`)
  return res.json()
}

export async function fetchMemoryUsage(sessionId?: string): Promise<{
  used_bytes: number
  capacity_bytes: number
  percent: number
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
  error?: string
}> {
  const res = await fetchWithRetry(`${BASE}/api/web/fetch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url }),
  })
  return res.json()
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
  const res = await fetchWithRetry(`${BASE}/api/chat/stream`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  })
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
