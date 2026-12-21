import { type Choice, type Message } from './store'

/**
 * API 基址：
 * - Vite dev（:5173）走独立后端 127.0.0.1:8720
 * - daemon 托管的 Web 面板（含手机/远程）走同源相对路径，避免把 API 打到访问者自己的 localhost
 * - Electron 走 IPC，不经过这里
 */
const DEV_BACKEND = 'http://127.0.0.1:8720'
const TOKEN_KEY = 'moe_token'

function apiBase(): string {
  if (typeof window === 'undefined') return DEV_BACKEND
  const isDev = window.location.port === '5173' || window.location.port === '5174'
  return isDev ? DEV_BACKEND : ''
}

/** 从 URL ?token= 读取并持久化 token（远程面板首次访问用），后续请求自动带上 */
function initTokenFromUrl(): void {
  if (typeof window === 'undefined') return
  try {
    const t = new URLSearchParams(window.location.search).get('token')
    if (t) {
      localStorage.setItem(TOKEN_KEY, t)
      // 用掉后从地址栏移除，避免 token 留在 URL/历史记录里
      const url = new URL(window.location.href)
      url.searchParams.delete('token')
      window.history.replaceState({}, '', url.pathname + url.search + url.hash)
    }
  } catch (_e) {
    /* localStorage/URL 不可用时忽略 */
  }
}
initTokenFromUrl()

function authHeaders(): Record<string, string> {
  if (typeof window === 'undefined') return {}
  try {
    const t = localStorage.getItem(TOKEN_KEY)
    return t ? { 'x-moe-token': t } : {}
  } catch (_e) {
    return {}
  }
}

// ============ 通道选择 ============
// 部署形态决定通道：Electron 模式（preload 注入了 electronAPI.api）走 named pipe + CBOR，
// 浏览器/standalone 模式走 HTTP。运行中不做通道降级。

function isIPCMode(): boolean {
  return typeof window !== 'undefined' && !!window.electronAPI?.api
}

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
  usage?: SessionUsageSummary | null
}

// 会话级用量摘要（T1.2：done 事件与会话列表共用）
export interface SessionUsageSummary {
  model: string
  requests: number
  input_tokens: number
  output_tokens: number
  cache_read_tokens: number
  cache_write_tokens: number
  total_tokens: number
  cost_usd: number
}

// 用量展示格式化（跨组件复用）：$0.0123 / 12.3k
export function formatCost(usd: number): string {
  if (!usd) return ''
  return `$${usd < 0.01 ? usd.toFixed(4) : usd.toFixed(2)}`
}

export function formatTokens(n: number): string {
  if (!n) return ''
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n)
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

// MCP 服务器状态（阶段 4）
export interface McpStatusInfo {
  config_path: string | null
  servers: Array<{
    name: string
    connected: boolean
    tools: string[]
  }>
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
  | { type: 'tool_update'; name: string; partial: string }
  | { type: 'session'; session_id: string }
  | { type: 'turn_start' }
  | { type: 'turn_end' }
  | {
      type: 'retry'
      attempt: number
      delay_ms: number
      reason?: string
      keep_chars?: number
      discarded_chars?: number
    }
  | { type: 'compact'; summary: string; replaced: number; tier?: 'micro' | 'auto' }
  | {
      type: 'permission_request'
      request_id: string
      name: string
      args?: Record<string, unknown>
      reason: string
    }
  | { type: 'error'; message: string }
  | { type: 'done'; usage?: SessionUsageSummary }

// ============ 权限（§10.4）============

// 响应权限弹窗：request_id 来自 permission_request 事件；IPC/HTTP 双通道走统一 request()
export async function respondPermission(
  requestId: string,
  allow: boolean,
  remember: boolean
): Promise<void> {
  await request('POST', '/api/permission', {
    body: { request_id: requestId, allow, remember },
  })
}

// ============ 崩溃恢复（§14.2）============

export interface ResumeStatus {
  resume_available: boolean
  turn_n: number
  last_message?: { role: string; content: string } | null
}

// 查询会话是否有未完成的 turn（进程崩溃遗留）；返回最后一条消息供前端提示
export async function getResumeStatus(sessionId: string): Promise<ResumeStatus | null> {
  try {
    return await request<ResumeStatus>('GET', '/api/sessions/resume', {
      query: { session_id: sessionId },
    })
  } catch {
    return null
  }
}

// 用户选择放弃恢复 → 清理 activeTurn（避免下次仍提示）
export async function discardResume(sessionId: string): Promise<void> {
  await request('DELETE', '/api/sessions/resume', {
    query: { session_id: sessionId },
  }).catch(() => {})
}

// ============ HTTP 通道：fetch 重试 ============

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

// ============ 统一请求助手 ============
// IPC 模式：走 named pipe + CBOR（api.call）；HTTP 模式：走 fetch + JSON
// 两路返回的 data 形状完全一致（后端 dispatch 单一数据源），消费端零差异

type Query = Record<string, string>

export async function request<T>(
  method: string,
  urlPath: string,
  opts: { query?: Query; body?: unknown; keepalive?: boolean } = {}
): Promise<T> {
  if (isIPCMode()) {
    const r = await window.electronAPI!.api!.call(
      method,
      urlPath,
      opts.query || {},
      opts.body ?? null
    )
    if (r.error) throw new Error(r.error)
    return r.data as T
  }
  // HTTP
  const qs =
    opts.query && Object.keys(opts.query).length
      ? '?' +
        Object.entries(opts.query)
          .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
          .join('&')
      : ''
  const url = `${apiBase()}${urlPath}${qs}`
  const init: RequestInit = { method, headers: { ...authHeaders() } }
  if (opts.body !== undefined) {
    init.headers = { ...init.headers, 'Content-Type': 'application/json' }
    init.body = JSON.stringify(opts.body)
    if (opts.keepalive) (init as RequestInit & { keepalive?: boolean }).keepalive = true
  }
  const res = await fetchWithRetry(url, init)
  return res.json() as Promise<T>
}

// ============ 通用请求 ============

export async function checkHealth(): Promise<boolean> {
  try {
    if (isIPCMode()) {
      return await window.electronAPI!.api!.isReady()
    }
    const data = await request<{ status: string }>('GET', '/api/health')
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
  return request('POST', '/api/test', { body: config })
}

// ============ 技能 ============

export async function fetchSkills(): Promise<Skill[]> {
  const data = await request<{ skills?: Skill[] }>('GET', '/api/skills')
  return data.skills || []
}

// ============ 专家内化（技能作为训练数据 → 内化手册注入系统提示）============

export interface ExpertEvalCase {
  id?: string
  input: string
  mustInclude?: string[]
  mustNotInclude?: string[]
}

export interface ExpertEvolutionLog {
  at: string
  applied: boolean
  reason: string
  sessionId?: string
  currentPassed?: number
  candidatePassed?: number
  total?: number
}

export interface ExpertInfo {
  id: string
  name: string
  description: string
  prompt: string
  version: number
  sourceSkill: string
  referenceIndex?: string[]
  allowedTools?: string[]
  triggers?: string[]
  model?: string
  createdAt: string
  updatedAt: string
  promptNote?: string
  history?: Array<{ version: number; at: string; note: string }>
  cases?: ExpertEvalCase[]
  evolutionLog?: ExpertEvolutionLog[]
}

export interface ExpertLLMRequest {
  provider: string
  base_url: string
  api_key: string
  model: string
}

export async function fetchExperts(): Promise<ExpertInfo[]> {
  const data = await request<{ experts?: ExpertInfo[] }>('GET', '/api/experts')
  return data.experts || []
}

export async function compileExpert(
  skillName: string,
  opts?: { llm?: ExpertLLMRequest; useLLM?: boolean; maxChars?: number }
): Promise<ExpertInfo> {
  const data = await request<{ ok?: boolean; expert?: ExpertInfo; error?: string }>(
    'POST',
    '/api/experts/compile',
    {
      body: {
        skill_name: skillName,
        llm: opts?.llm,
        use_llm: opts?.useLLM,
        max_chars: opts?.maxChars,
      },
    }
  )
  if (!data.ok || !data.expert) throw new Error(data.error || '内化失败')
  return data.expert
}

export async function refineExpert(
  expertId: string,
  opts: { llm: ExpertLLMRequest; sessionId?: string; notes?: string; maxChars?: number }
): Promise<ExpertInfo> {
  const data = await request<{ ok?: boolean; expert?: ExpertInfo; error?: string }>(
    'POST',
    '/api/experts/refine',
    {
      body: {
        expert_id: expertId,
        llm: opts.llm,
        session_id: opts.sessionId,
        notes: opts.notes,
        max_chars: opts.maxChars,
      },
    }
  )
  if (!data.ok || !data.expert) throw new Error(data.error || '进化失败')
  return data.expert
}

export async function rollbackExpert(expertId: string, version: number): Promise<ExpertInfo> {
  const data = await request<{ ok?: boolean; expert?: ExpertInfo; error?: string }>(
    'POST',
    '/api/experts/rollback',
    { body: { expert_id: expertId, version } }
  )
  if (!data.ok || !data.expert) throw new Error(data.error || '回滚失败')
  return data.expert
}

/** 带评测门禁的进化：候选手册需在专家自带评测用例上严格优于当前版才会被采纳 */
export async function evolveExpert(
  expertId: string,
  opts: { llm: ExpertLLMRequest; sessionId?: string; notes?: string; maxChars?: number }
): Promise<{
  applied: boolean
  reason: string
  expert: ExpertInfo
  currentPassed?: number
  candidatePassed?: number
  total?: number
}> {
  const data = await request<{
    ok?: boolean
    error?: string
    applied?: boolean
    reason?: string
    expert?: ExpertInfo
    currentPassed?: number
    candidatePassed?: number
    total?: number
  }>('POST', '/api/experts/evolve', {
    body: {
      expert_id: expertId,
      llm: opts.llm,
      session_id: opts.sessionId,
      notes: opts.notes,
      max_chars: opts.maxChars,
    },
  })
  if (!data.ok || !data.expert) throw new Error(data.error || '进化失败')
  return {
    applied: !!data.applied,
    reason: data.reason || '',
    expert: data.expert,
    currentPassed: data.currentPassed,
    candidatePassed: data.candidatePassed,
    total: data.total,
  }
}

export async function saveExpertCases(
  expertId: string,
  cases: ExpertEvalCase[]
): Promise<ExpertInfo> {
  const data = await request<{ ok?: boolean; expert?: ExpertInfo; error?: string }>(
    'POST',
    '/api/experts/cases',
    { body: { expert_id: expertId, cases } }
  )
  if (!data.ok || !data.expert) throw new Error(data.error || '保存评测用例失败')
  return data.expert
}

// ============ 工作区文件 ============

export async function fetchFileTree(wsPath: string): Promise<TreeNode[]> {
  const data = await request<{ tree?: TreeNode[]; error?: string }>('GET', '/api/workspace/tree', {
    query: { ws_path: wsPath },
  })
  if (data.error) throw new Error(data.error)
  return data.tree || []
}

export async function fetchSubTree(wsPath: string, dirPath: string): Promise<TreeNode[]> {
  const data = await request<{ tree?: TreeNode[] }>('GET', '/api/workspace/subtree', {
    query: { ws_path: wsPath, dir_path: dirPath },
  })
  return data.tree || []
}

export async function searchWorkspace(
  wsPath: string,
  query: string,
  limit = 50
): Promise<FileSearchResult[]> {
  const data = await request<{ results?: FileSearchResult[] }>('GET', '/api/workspace/search', {
    query: { ws_path: wsPath, q: query, limit: String(limit) },
  })
  return data.results || []
}

export async function searchWorkspaceContent(
  wsPath: string,
  query: string,
  limit = 50
): Promise<FileSearchResult[]> {
  const data = await request<{ results?: FileSearchResult[] }>(
    'GET',
    '/api/workspace/search-content',
    { query: { ws_path: wsPath, q: query, limit: String(limit) } }
  )
  return data.results || []
}

export async function fetchFileContent(wsPath: string, path: string): Promise<string> {
  const data = await request<{ content?: string; error?: string }>('GET', '/api/workspace/read', {
    query: { ws_path: wsPath, file_path: path },
  })
  if (data.error) throw new Error(data.error)
  return data.content || ''
}

export async function saveFileContent(
  wsPath: string,
  path: string,
  content: string
): Promise<void> {
  const data = await request<{ ok?: boolean; error?: string }>('POST', '/api/workspace/write', {
    body: { ws_path: wsPath, file_path: path, content },
  })
  if (!data.ok) throw new Error(data.error || '写入失败')
}

/** 重命名工作区内的文件/目录（同目录改名），成功返回新的工作区相对路径 */
export async function renameWorkspaceEntry(
  wsPath: string,
  filePath: string,
  newName: string
): Promise<{ ok: boolean; path: string; error: string }> {
  const data = await request<{ ok?: boolean; path?: string; error?: string }>(
    'POST',
    '/api/workspace/rename',
    { body: { ws_path: wsPath, file_path: filePath, new_name: newName } }
  )
  return { ok: data.ok === true, path: data.path || '', error: data.error || '' }
}

/** 删除工作区内的文件/目录（目录递归删除） */
export async function deleteWorkspaceEntry(
  wsPath: string,
  filePath: string
): Promise<{ ok: boolean; error: string }> {
  const data = await request<{ ok?: boolean; error?: string }>('POST', '/api/workspace/delete', {
    body: { ws_path: wsPath, file_path: filePath },
  })
  return { ok: data.ok === true, error: data.error || '' }
}

// ============ 工作模式输入文档 ============

export const WORK_INPUT_DIR = 'input'
export const WORK_OUTPUT_DIR = 'output'
export const WORK_INPUT_FILE = 'input/input.md'
export const WORK_INPUT_ASSETS_DIR = 'input/input-assets'

/** 自动创建 input.md 时的初始内容：完全空白 */
export const WORK_INPUT_TEMPLATE = ''

/** 旧版本写入的占位模板：若文件内容仍与它完全一致，则视为未编辑并清空 */
const LEGACY_INPUT_TEMPLATE = `# 输入文档

请在这里写下对项目文档的编辑要求，例如：

- 修改某个文档的……
- 新增一个文档说明……

（停止输入 5 秒后会自动保存，并触发 AI 按本文件的内容修改项目中的输出文档）
`

export function isLegacyWorkInputTemplate(text: string): boolean {
  return text === LEGACY_INPUT_TEMPLATE || text === LEGACY_INPUT_TEMPLATE.replace(/\n/g, '\r\n')
}

/** 系统文件选择器选中的绝对路径 → 工作区相对路径（不在工作区内返回 ok:false） */
export async function toWorkspaceRelPath(
  wsPath: string,
  absPath: string
): Promise<{ ok: boolean; path: string; error: string }> {
  const data = await request<{ ok?: boolean; path?: string; error?: string }>(
    'GET',
    '/api/workspace/rel',
    { query: { ws_path: wsPath, abs_path: absPath } }
  )
  return { ok: data.ok === true, path: data.path || '', error: data.error || '' }
}

/**
 * 选择工作区后确保工作区结构：
 * - 创建 input/ 与 output/ 两个文件夹；
 * - 确保 input/input.md 存在（不存在时把根目录旧 input.md 迁移进来，否则创建空文件）；
 * - 若 input/input.md 内容仍是旧版未编辑的占位模板，则清空。
 */
export async function ensureWorkInputDoc(
  wsPath: string
): Promise<{ ok: boolean; inputPath: string; created: boolean }> {
  if (!wsPath) return { ok: false, inputPath: '', created: false }
  let data: { ok?: boolean; inputPath?: string; created?: boolean; error?: string }
  try {
    data = await request<{
      ok?: boolean
      inputPath?: string
      created?: boolean
      error?: string
    }>('POST', '/api/work/init', { body: { ws_path: wsPath } })
  } catch (e) {
    console.warn('[work] init workspace failed:', e)
    return { ok: false, inputPath: '', created: false }
  }
  if (!data.ok || !data.inputPath) {
    console.warn('[work] init workspace failed:', data.error || 'unknown')
    return { ok: false, inputPath: '', created: false }
  }
  const inputPath = data.inputPath
  try {
    const existing = await fetchFileContent(wsPath, inputPath)
    if (existing !== undefined && isLegacyWorkInputTemplate(existing)) {
      try {
        await saveWorkFile(wsPath, inputPath, '')
      } catch (e) {
        console.warn('[work] clear legacy input.md failed:', e)
      }
    }
  } catch {
    /* 忽略模板检查失败，不影响工作区初始化 */
  }
  return { ok: true, inputPath, created: data.created === true }
}

// ============ 模型 ============

export async function fetchProviders(): Promise<Record<string, ProviderInfo>> {
  const data = await request<{ providers?: Record<string, ProviderInfo> }>(
    'GET',
    '/api/models/providers'
  )
  return data.providers || {}
}

export interface ProviderModelOption {
  id: string
  name: string
}

/** 向提供商接口获取可用模型列表（OpenAI/Anthropic 兼容 GET /models） */
export async function fetchModelList(config: {
  provider: string
  base_url: string
  api_key: string
}): Promise<{ ok: boolean; models: ProviderModelOption[]; error?: string }> {
  return request('POST', '/api/models/list', { body: config })
}

export async function fetchUsage(): Promise<UsageInfo> {
  return request('GET', '/api/models/usage')
}

// ============ 本地模型路由 / 故障转移 / 聚合 ============

export interface RoutingTarget {
  entryId: string
  model: string
  label?: string
}

export interface RoutingRule {
  id: string
  failover: boolean
  retries: number
  timeoutMs: number
  targets: RoutingTarget[]
}

export interface RoutingCircuitConfig {
  failureThreshold: number
  resetTimeoutMs: number
  successThreshold: number
}

export interface RoutingConfig {
  enabled: boolean
  port: number
  aggregate: boolean
  routes: RoutingRule[]
  circuit: RoutingCircuitConfig
}

export interface RoutingCatalogModel {
  id: string
  provider: string
  entryId: string
  model: string
  label?: string
  source: 'aggregate' | 'route'
}

export interface RoutingHealthItem {
  key: string
  state: 'closed' | 'open' | 'half_open'
  failures: number
  successes: number
  openedAt?: number
  lastError?: string
  updatedAt: string
}

export interface RoutingEventItem {
  at: string
  model: string
  action: 'failover' | 'error' | 'skip'
  target?: string
  error?: string
}

export interface RoutingRequestLog {
  at: string
  model: string
  protocol: 'openai' | 'anthropic'
  stream: boolean
  status: 'ok' | 'error'
  target?: string
  attempts: number
  latencyMs: number
  promptTokens?: number
  completionTokens?: number
  error?: string
}

export interface RoutingStats {
  startedAt: string
  totalRequests: number
  succeeded: number
  failed: number
  promptTokens: number
  completionTokens: number
  totalTokens: number
  byModel: Record<string, { requests: number; tokens: number }>
}

export interface RoutingSnapshot {
  config: RoutingConfig
  status: { running: boolean; port: number; baseUrl: string; error?: string }
  models: RoutingCatalogModel[]
  health: RoutingHealthItem[]
  events: RoutingEventItem[]
  stats: RoutingStats
  requests: RoutingRequestLog[]
}

export async function fetchRouting(): Promise<RoutingSnapshot> {
  return request<RoutingSnapshot>('GET', '/api/routing')
}

export async function saveRouting(config: RoutingConfig): Promise<RoutingSnapshot> {
  const data = await request<RoutingSnapshot & { ok?: boolean; error?: string }>(
    'PUT',
    '/api/routing',
    { body: config }
  )
  if (data.ok === false) throw new Error(data.error || '保存路由配置失败')
  return data
}

export async function resetRoutingHealth(): Promise<RoutingSnapshot> {
  return request<RoutingSnapshot>('POST', '/api/routing/reset', { body: {} })
}

// ============ MCP（阶段 4）============

export async function fetchMcpStatus(): Promise<McpStatusInfo> {
  return request('GET', '/api/mcp/status')
}

// ============ 会话与记忆 ============

export async function fetchMessages(sessionId: string): Promise<Message[]> {
  const data = await request<{ messages?: Message[] }>('GET', '/api/messages', {
    query: { session_id: sessionId },
  })
  return data.messages || []
}

export async function fetchSessions(limit = 20, offset = 0): Promise<SessionInfo[]> {
  const data = await request<{ sessions?: SessionInfo[] }>('GET', '/api/sessions', {
    query: { limit: String(limit), offset: String(offset) },
  })
  return data.sessions || []
}

// T1.5 会话历史全文搜索：query ≥2 字符，返回命中会话 + 关键词上下文片段
export interface SearchHit {
  sessionId: string
  snippet: string
  updatedAt: string
  turnCount: number
  matchCount: number
}

export async function searchSessions(query: string, limit = 20): Promise<SearchHit[]> {
  const data = await request<{ results?: SearchHit[] }>('GET', '/api/search', {
    query: { q: query, limit: String(limit) },
  })
  return data.results || []
}

// 会话重命名：改名后会话 id 变为新名称，返回新 id（调用方需按新 id 刷新）
export async function renameSession(sessionId: string, newName: string): Promise<string> {
  const data = await request<{ ok?: boolean; session_id?: string; error?: string }>(
    'POST',
    '/api/sessions/rename',
    { body: { session_id: sessionId, new_name: newName } }
  )
  if (!data.ok || !data.session_id) throw new Error(data.error || '重命名失败')
  return data.session_id
}

// 删除指定会话（抹除磁盘上的 sessions/<id>.json）
export async function deleteSession(sessionId: string): Promise<void> {
  const data = await request<{ ok?: boolean; error?: string }>('DELETE', '/api/sessions', {
    query: { session_id: sessionId },
  })
  if (!data.ok) throw new Error(data.error || '删除失败')
}

// 导入记忆：传入消息数组，后端生成新 sessionId 落盘，返回新会话 id
export async function importSession(messages: unknown[]): Promise<string> {
  const data = await request<{ ok?: boolean; session_id?: string; error?: string }>(
    'POST',
    '/api/sessions/import',
    { body: { messages } }
  )
  if (!data.ok || !data.session_id) throw new Error(data.error || '导入失败')
  return data.session_id
}

export async function fetchMemoryUsage(sessionId?: string): Promise<{
  used_bytes: number
  capacity_bytes: number
  percent: number
  turn_count?: number
}> {
  // 后端 /api/memory/usage 接受可选 session_id 查询参数，按会话统计用量
  const query: Query = sessionId ? { session_id: sessionId } : {}
  return request('GET', '/api/memory/usage', { query })
}

// ============ 网页抓取 ============

export async function webFetchContent(url: string): Promise<{
  title: string
  content: string
  blocks?: WebBlock[]
  error?: string
}> {
  return request('GET', '/api/web/fetch', { query: { url } })
}

// 上报内置浏览器当前展示页面 URL（供后端 web_fetch 缺省抓取当前页）
export async function setCurrentBrowserUrl(url: string): Promise<void> {
  await request('PUT', '/api/browser/current', { body: { url } })
}

// ============ 持久化配置 / 角色（后端磁盘，origin 无关）============

export async function fetchConfig(): Promise<Record<string, unknown>> {
  return request('GET', '/api/config')
}

export async function saveConfig(config: Record<string, unknown>): Promise<void> {
  // keepalive：页面卸载时（flushRemoteSave 触发）请求仍能发出，避免丢写
  await request('PUT', '/api/config', { body: config, keepalive: true })
}

// 字段级合并写入：body 为 partial config，后端按「标量覆盖 / models 按 id upsert / 数组整表替换」合并
// 用于 setConfig 的增量持久化，避免整体 PUT 并发覆盖丢字段
export async function patchConfig(patch: Record<string, unknown>): Promise<void> {
  await request('PATCH', '/api/config', { body: patch, keepalive: true })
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
  const data = await request<{ roles?: RoleData[] }>('GET', '/api/roles')
  return data.roles || []
}

export async function saveRoles(roles: RoleData[]): Promise<void> {
  await request('PUT', '/api/roles', { body: { roles } })
}

// ============ 流式聊天 ============

/**
 * IPC 流式：通过 preload.api 订阅事件，汇聚成 async generator
 * 取消：signal.abort → api.chatStreamCancel(id)（软取消，daemon 在 for await 中 break）
 */
async function* chatStreamIPC(
  body: Record<string, unknown>,
  signal?: AbortSignal
): AsyncGenerator<ChatStreamEvent> {
  const api = window.electronAPI!.api!
  const start = await api.chatStreamStart(body)
  if (start.error) throw new Error(start.error)
  const id = start.id

  const queue: ChatStreamEvent[] = []
  let done = false
  let endError: string | null = null
  let resolveNext: (() => void) | null = null

  const onAbort = () => {
    api.chatStreamCancel(id)
    // 唤醒正在等待的循环，让 signal.aborted 立即生效（即时中断）
    if (resolveNext) {
      const r = resolveNext
      resolveNext = null
      r()
    }
  }
  if (signal) {
    if (signal.aborted) {
      api.chatStreamCancel(id)
      return
    }
    signal.addEventListener('abort', onAbort, { once: true })
  }

  const unsubEvent = api.onStreamEvent((payload: { id: string; event: ChatStreamEvent }) => {
    if (payload.id !== id) return
    queue.push(payload.event)
    if (resolveNext) {
      const r = resolveNext
      resolveNext = null
      r()
    }
  })
  const unsubEnd = api.onStreamEnd((payload: { id: string; error: string | null }) => {
    if (payload.id !== id) return
    endError = payload.error
    done = true
    if (resolveNext) {
      const r = resolveNext
      resolveNext = null
      r()
    }
  })

  try {
    while (true) {
      // 用户点击"停止"：立即中断等待，不再干等 daemon 的结束事件
      if (signal?.aborted) {
        throw new DOMException('The operation was aborted.', 'AbortError')
      }
      if (queue.length) {
        yield queue.shift() as ChatStreamEvent
      } else if (done) {
        if (endError) throw new Error(endError)
        break
      } else {
        await new Promise<void>((r) => {
          resolveNext = r
        })
      }
    }
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort)
    unsubEvent()
    unsubEnd()
  }
}

/**
 * HTTP 流式：SSE（text/event-stream），data: JSON\n\n
 */
async function* sseStream(
  url: string,
  body: Record<string, unknown>,
  signal?: AbortSignal
): AsyncGenerator<unknown> {
  const res = await fetchWithRetry(
    url,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders() },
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
        yield JSON.parse(trimmed.slice(6))
      } catch {
        // 忽略解析失败的行
      }
    }
  }
}

async function* chatStreamHTTP(
  body: { message: string; session_id: string; config: Record<string, unknown> },
  signal?: AbortSignal
): AsyncGenerator<ChatStreamEvent> {
  yield* sseStream(`${apiBase()}/api/chat`, body, signal) as AsyncGenerator<ChatStreamEvent>
}

export async function* chatStream(
  body: {
    message: string
    session_id: string
    config: Record<string, unknown>
  },
  signal?: AbortSignal
): AsyncGenerator<ChatStreamEvent> {
  if (isIPCMode()) {
    yield* chatStreamIPC(body, signal)
  } else {
    yield* chatStreamHTTP(body, signal)
  }
}

// ============ 工作模式 ============

export type WorkStreamEvent =
  | { type: 'status'; message: string }
  | { type: 'analysis_mode'; mode: 'full' | 'incremental'; reason: string }
  | { type: 'warning'; message: string }
  | { type: 'tool_start'; name: string; args: Record<string, unknown> }
  | { type: 'tool_end'; name: string; ok: boolean }
  | { type: 'file_changed'; path: string; created: boolean }
  | { type: 'done'; changed: Array<{ path: string; created: boolean }>; summary: string }
  | { type: 'error'; message: string }

export interface WorkStreamBody {
  work: true
  ws_path: string
  input_path: string
  config: {
    provider: string
    base_url: string
    api_key: string
    model: string
    temperature: number
    /** 当前模型是否支持视觉输入（缺省时后端按提供商目录推导） */
    vision?: boolean
  }
}

export async function* workStream(
  body: WorkStreamBody,
  signal?: AbortSignal
): AsyncGenerator<WorkStreamEvent> {
  if (isIPCMode()) {
    yield* chatStreamIPC(
      body as unknown as Record<string, unknown>,
      signal
    ) as AsyncGenerator<WorkStreamEvent>
  } else {
    yield* sseStream(
      `${apiBase()}/api/work/run`,
      body as unknown as Record<string, unknown>,
      signal
    ) as AsyncGenerator<WorkStreamEvent>
  }
}

export interface WorkHistoryMeta {
  id: string
  time: string
  size: number
  reason: 'ai' | 'manual' | 'restore'
}

export async function fetchWorkHistory(
  wsPath: string,
  filePath: string
): Promise<WorkHistoryMeta[]> {
  const data = await request<{ versions?: WorkHistoryMeta[]; error?: string }>(
    'GET',
    '/api/work/history',
    { query: { ws_path: wsPath, file_path: filePath } }
  )
  if (data.error) throw new Error(data.error)
  return data.versions || []
}

export async function fetchWorkHistoryItem(
  wsPath: string,
  filePath: string,
  id: string
): Promise<{ content: string; version: WorkHistoryMeta }> {
  const data = await request<{ content?: string; version?: WorkHistoryMeta; error?: string }>(
    'GET',
    '/api/work/history/item',
    { query: { ws_path: wsPath, file_path: filePath, id } }
  )
  if (data.error) throw new Error(data.error)
  return { content: data.content || '', version: data.version as WorkHistoryMeta }
}

export async function restoreWorkHistory(
  wsPath: string,
  filePath: string,
  id: string
): Promise<{ ok: boolean; content: string; error: string }> {
  const data = await request<{ ok?: boolean; content?: string; error?: string }>(
    'POST',
    '/api/work/history/restore',
    { body: { ws_path: wsPath, file_path: filePath, id } }
  )
  return { ok: data.ok === true, content: data.content || '', error: data.error || '' }
}

export async function saveWorkFile(
  wsPath: string,
  filePath: string,
  content: string
): Promise<void> {
  const data = await request<{ ok?: boolean; error?: string }>('POST', '/api/work/save', {
    body: { ws_path: wsPath, file_path: filePath, content },
  })
  if (!data.ok) throw new Error(data.error || '保存失败')
}

/** 保存输入文档中粘贴/拖拽/插入的图片到工作区 input/input-assets/，返回工作区相对路径（name 用于保留原始文件名） */
export async function saveWorkAsset(
  wsPath: string,
  dataUrl: string,
  name?: string
): Promise<{ ok: boolean; path: string; error: string }> {
  const data = await request<{ ok?: boolean; path?: string; error?: string }>(
    'POST',
    '/api/work/asset',
    { body: { ws_path: wsPath, data_url: dataUrl, name: name || '' } }
  )
  return { ok: data.ok === true, path: data.path || '', error: data.error || '' }
}

/** 读取工作区图片资产为 data URL（用于输入区缩略图预览） */
export async function fetchWorkAsset(wsPath: string, filePath: string): Promise<string> {
  const data = await request<{ ok?: boolean; data_url?: string; error?: string }>(
    'GET',
    '/api/work/asset',
    { query: { ws_path: wsPath, file_path: filePath } }
  )
  if (!data.ok || !data.data_url) throw new Error(data.error || '读取图片失败')
  return data.data_url
}

// ============ 自治任务（Mission）：目标 + 验收合同 → 持续自动完成 ============

export type MissionStatus =
  | 'draft'
  | 'active'
  | 'running'
  | 'waiting'
  | 'needs_user'
  | 'paused'
  | 'done'
  | 'blocked'
  | 'failed'

export interface MissionGateResult {
  ok: boolean
  exitCode: number | null
  outputTail: string
  at: string
  durationMs?: number
  frozenViolation?: string
}

export interface MissionGate {
  id: string
  command: string
  cwd?: string
  timeoutMs?: number
  retries?: number
  frozenPaths?: string[]
  frozenSnapshot?: Record<string, string>
  consecutiveFailures?: number
  lastResult?: MissionGateResult
}

export interface MissionAcceptance {
  outcome: string
  verification: string
  constraints?: string
  boundaries?: string
  stopWhen?: string
  gates: MissionGate[]
  judge: boolean
}

export interface MissionSchedule {
  kind: 'once' | 'interval' | 'cron' | 'self-paced'
  at?: string
  everyMs?: number
  cron?: string
  minIntervalMs?: number
  maxIntervalMs?: number
}

export interface MissionBudget {
  maxTurns: number
  maxTokens?: number
  maxCostUsd?: number
  deadline?: string
}

export interface MissionEscalation {
  id: string
  kind: 'credential' | 'decision' | 'payment' | 'human_action' | 'blocked'
  question: string
  tried: string[]
  steps: string[]
  blocking: boolean
  createdAt: string
  resolvedAt?: string
  answer?: string
}

export interface MissionVerdict {
  verdict: 'done' | 'continue' | 'wait' | 'needs_user' | 'blocked'
  reason: string
  at: string
  failOpen?: boolean
}

export interface MissionLLMRequest {
  provider: string
  base_url?: string
  api_key?: string
  model: string
  temperature?: number
  max_tokens?: number
}

export interface MilestoneDef {
  id: string
  label: string
  stage?: string
  kind: 'words' | 'money' | 'manual'
  target?: number
  unit?: string
}

/** 子 Agent 结构化回执（mission_report） */
export interface MissionReport {
  outcome: 'succeeded' | 'failed'
  summary: string
  files: string[]
  at: string
  turn?: number
}

/** 子任务向父任务/用户的提问（mission_ask） */
export interface MissionAsk {
  id: string
  question: string
  options: string[]
  blocking: boolean
  createdAt: string
  answer?: string
  answeredAt?: string
  answeredBy?: 'parent' | 'user'
  denied?: boolean
  reason?: string
}

/** 决策门：阻塞任务直到明确裁决，首个裁决生效（不同答案报 answer_conflict） */
export interface DecisionGate {
  id: string
  question: string
  options: string[]
  createdAt: string
  createdBy?: string
  status: 'open' | 'resolved'
  resolution?: string
  resolvedAt?: string
  resolvedBy?: string
  reason?: string
}

/** 任务分层记忆：persona（人设与约束）+ notes（事实/偏好/教训），previous 用于撤销整理 */
export interface MissionMemory {
  persona?: string
  notes?: string
  updatedAt?: string
  lastUpkeepAt?: string
  previous?: { at: string; reason: string; persona?: string; notes?: string }
}

/** 只读巡检生成的下一步建议 */
export interface MissionSuggestion {
  id: string
  text: string
  at: string
  status: 'new' | 'adopted' | 'dismissed'
}

/** 事件触发规则（支持 github.* 前缀通配与 *） */
export interface MissionTriggerRule {
  event: string
  source?: string
}

export interface Mission {
  id: string
  /** 父任务 id：由父任务经 mission_spawn 派生的并行子 Agent */
  parentId?: string
  expertId?: string
  title: string
  objective: string
  acceptance: MissionAcceptance
  schedule: MissionSchedule
  budget: MissionBudget
  permissionTier: 'readonly' | 'workspace' | 'full'
  workspace?: string
  llm?: MissionLLMRequest
  status: MissionStatus
  turnsUsed: number
  subgoals: string[]
  milestones?: MilestoneDef[]
  artifacts: string[]
  escalation?: MissionEscalation
  report?: MissionReport
  ask?: MissionAsk
  decisionGates?: DecisionGate[]
  memory?: MissionMemory
  suggestions?: MissionSuggestion[]
  triggers?: MissionTriggerRule[]
  notepad: Record<string, string>
  lastReply?: string
  lastVerdict?: MissionVerdict
  selfPaceMs?: number
  lastDigest?: string
  pausedReason?: string
  createdAt: string
  updatedAt: string
  lastRunAt?: string
  nextRunAt?: string
  doneAt?: string
}

export interface MissionEvent {
  at?: string
  type: string
  [key: string]: unknown
}

export interface MissionInboxItem {
  mission_id: string
  title: string
  objective?: string
  status: MissionStatus
  escalation: MissionEscalation
}

export interface CreateMissionRequest {
  objective: string
  title?: string
  expert_id?: string
  acceptance?: Omit<Partial<MissionAcceptance>, 'gates'> & {
    gates?: Array<string | Partial<MissionGate>>
  }
  schedule?: MissionSchedule
  budget?: Partial<MissionBudget>
  permission_tier?: 'readonly' | 'workspace' | 'full'
  workspace?: string
  llm?: MissionLLMRequest
  subgoals?: string[]
  milestones?: MilestoneDef[]
  memory?: Partial<MissionMemory>
  triggers?: MissionTriggerRule[]
  draft?: boolean
}

export async function fetchMissions(): Promise<Mission[]> {
  const data = await request<{ missions?: Mission[] }>('GET', '/api/missions')
  return data.missions || []
}

export async function createMission(input: CreateMissionRequest): Promise<Mission> {
  const data = await request<{ ok?: boolean; mission?: Mission; error?: string }>(
    'POST',
    '/api/missions',
    {
      body: input,
    }
  )
  if (!data.ok || !data.mission) throw new Error(data.error || '创建任务失败')
  return data.mission
}

export async function draftMissionContract(
  objective: string,
  opts?: { workspace?: string; llm?: MissionLLMRequest }
): Promise<{ contract: MissionAcceptance; drafted: boolean; error?: string }> {
  const data = await request<{
    ok?: boolean
    contract?: MissionAcceptance
    drafted?: boolean
    error?: string
  }>('POST', '/api/missions/draft-contract', {
    body: { objective, workspace: opts?.workspace, llm: opts?.llm },
  })
  if (!data.ok || !data.contract) throw new Error(data.error || '生成验收合同失败')
  return { contract: data.contract, drafted: !!data.drafted, error: data.error }
}

export async function fetchMission(
  id: string
): Promise<{ mission: Mission; events: MissionEvent[] }> {
  const data = await request<{ mission?: Mission; events?: MissionEvent[]; error?: string }>(
    'GET',
    `/api/missions/${encodeURIComponent(id)}`
  )
  if (!data.mission) throw new Error(data.error || '任务不存在')
  return { mission: data.mission, events: data.events || [] }
}

export async function patchMission(
  id: string,
  patch: Partial<CreateMissionRequest> & { subgoals?: string[] }
): Promise<Mission> {
  const data = await request<{ ok?: boolean; mission?: Mission; error?: string }>(
    'PATCH',
    `/api/missions/${encodeURIComponent(id)}`,
    { body: patch }
  )
  if (!data.ok || !data.mission) throw new Error(data.error || '更新任务失败')
  return data.mission
}

export async function deleteMission(id: string): Promise<void> {
  await request('DELETE', `/api/missions/${encodeURIComponent(id)}`)
}

async function missionAction(
  id: string,
  action: 'activate' | 'pause' | 'resume' | 'respond' | 'run-now',
  body?: unknown
): Promise<{ mission?: Mission; ran?: boolean; skipped?: string }> {
  const data = await request<{
    ok?: boolean
    mission?: Mission
    ran?: boolean
    skipped?: string
    error?: string
  }>('POST', `/api/missions/${encodeURIComponent(id)}/${action}`, { body: body ?? {} })
  if (data.ok === false) throw new Error(data.error || `操作失败：${action}`)
  return { mission: data.mission, ran: data.ran, skipped: data.skipped }
}

export async function activateMission(id: string): Promise<Mission | undefined> {
  return (await missionAction(id, 'activate')).mission
}

export async function pauseMission(id: string, reason?: string): Promise<Mission | undefined> {
  return (await missionAction(id, 'pause', { reason })).mission
}

export async function resumeMission(id: string): Promise<Mission | undefined> {
  return (await missionAction(id, 'resume')).mission
}

export async function respondMission(id: string, answer: string): Promise<Mission | undefined> {
  return (await missionAction(id, 'respond', { answer })).mission
}

export async function runMissionNow(
  id: string
): Promise<{ ran: boolean; skipped: string; mission?: Mission }> {
  const r = await missionAction(id, 'run-now')
  return { ran: !!r.ran, skipped: r.skipped || '', mission: r.mission }
}

/** 外部事件触发任务（webhook / 定时外部系统回调） */
export async function triggerMission(
  id: string,
  input: { event?: string; payload?: unknown; source?: string } = {}
): Promise<{ ok: boolean; queued?: boolean; error?: string; mission?: Mission }> {
  const data = await request<{ ok?: boolean; queued?: boolean; error?: string; mission?: Mission }>(
    'POST',
    `/api/missions/${encodeURIComponent(id)}/trigger`,
    { body: input }
  )
  return {
    ok: data.ok !== false,
    queued: !!data.queued,
    error: data.error ? String(data.error) : undefined,
    mission: data.mission,
  }
}

export async function fetchMissionInbox(): Promise<MissionInboxItem[]> {
  const data = await request<{ inbox?: MissionInboxItem[] }>('GET', '/api/inbox')
  return data.inbox || []
}

// ============ 任务协作扩展（回执 / 提问 / 决策门 / 记忆 / 巡检 / 事件触发） ============

export interface MissionStats {
  total: number
  byStatus: Record<string, number>
  events: number
  index: 'sqlite' | 'json'
}

export async function fetchMissionStats(): Promise<MissionStats> {
  const data = await request<{ ok?: boolean; stats?: MissionStats; error?: string }>(
    'GET',
    '/api/missions/stats'
  )
  if (!data.stats) throw new Error(data.error || '获取任务统计失败')
  return data.stats
}

export async function fetchMissionGuide(): Promise<{ version: number; topic: string; text: string }> {
  const data = await request<{ ok?: boolean; version?: number; topic?: string; text?: string }>(
    'GET',
    '/api/missions/guide'
  )
  return { version: data.version || 0, topic: data.topic || 'mission', text: data.text || '' }
}

/** 回答子任务的提问（用户/父任务代为回答） */
export async function answerChildAsk(
  id: string,
  input: { answer?: string; deny?: boolean; reason?: string }
): Promise<{ ok: boolean; error?: string; mission?: Mission; woke?: boolean }> {
  const data = await request<{ ok?: boolean; error?: string; mission?: Mission; woke?: boolean }>(
    'POST',
    `/api/missions/${encodeURIComponent(id)}/ask-answer`,
    { body: input }
  )
  return { ok: data.ok !== false, error: data.error, mission: data.mission, woke: data.woke }
}

/** 裁决决策门（首个裁决生效；不同答案返回 conflict） */
export async function resolveMissionGate(
  id: string,
  gateId: string,
  resolution: string,
  reason?: string
): Promise<{ ok: boolean; conflict?: boolean; duplicate?: boolean; error?: string; woke?: boolean }> {
  const data = await request<{
    ok?: boolean
    conflict?: boolean
    duplicate?: boolean
    error?: string
    woke?: boolean
  }>('POST', `/api/missions/${encodeURIComponent(id)}/gates/resolve`, {
    body: { gate_id: gateId, resolution, reason },
  })
  return {
    ok: data.ok !== false,
    conflict: !!data.conflict,
    duplicate: !!data.duplicate,
    error: data.error,
    woke: data.woke,
  }
}

export async function runMemoryUpkeep(
  id: string,
  reason?: string
): Promise<{ ok: boolean; updated?: boolean; skipped?: string; error?: string }> {
  const data = await request<{ ok?: boolean; updated?: boolean; skipped?: string; error?: string }>(
    'POST',
    `/api/missions/${encodeURIComponent(id)}/memory/upkeep`,
    { body: { reason } }
  )
  return { ok: data.ok !== false, updated: data.updated, skipped: data.skipped, error: data.error }
}

export async function undoMissionMemory(
  id: string
): Promise<{ ok: boolean; error?: string; mission?: Mission }> {
  const data = await request<{ ok?: boolean; error?: string; mission?: Mission }>(
    'POST',
    `/api/missions/${encodeURIComponent(id)}/memory/undo`,
    { body: {} }
  )
  return { ok: data.ok !== false, error: data.error, mission: data.mission }
}

export async function runLookAround(
  id: string
): Promise<{ ok: boolean; error?: string; suggestions?: MissionSuggestion[] }> {
  const data = await request<{ ok?: boolean; error?: string; suggestions?: MissionSuggestion[] }>(
    'POST',
    `/api/missions/${encodeURIComponent(id)}/lookaround`,
    { body: {} }
  )
  return { ok: data.ok !== false, error: data.error, suggestions: data.suggestions }
}

export async function adoptSuggestion(
  id: string,
  suggestionId: string
): Promise<{ ok: boolean; error?: string; mission?: Mission }> {
  const data = await request<{ ok?: boolean; error?: string; mission?: Mission }>(
    'POST',
    `/api/missions/${encodeURIComponent(id)}/suggestions/${encodeURIComponent(suggestionId)}/adopt`,
    { body: {} }
  )
  return { ok: data.ok !== false, error: data.error, mission: data.mission }
}

export async function dismissSuggestion(
  id: string,
  suggestionId: string
): Promise<{ ok: boolean; error?: string; mission?: Mission }> {
  const data = await request<{ ok?: boolean; error?: string; mission?: Mission }>(
    'POST',
    `/api/missions/${encodeURIComponent(id)}/suggestions/${encodeURIComponent(suggestionId)}/dismiss`,
    { body: {} }
  )
  return { ok: data.ok !== false, error: data.error, mission: data.mission }
}

export async function cleanupMissionWorkspace(
  id: string
): Promise<{ ok: boolean; kept?: boolean; error?: string }> {
  const data = await request<{ ok?: boolean; kept?: boolean; error?: string }>(
    'POST',
    `/api/missions/${encodeURIComponent(id)}/cleanup`,
    { body: {} }
  )
  return { ok: data.ok !== false, kept: data.kept, error: data.error }
}

/** 投递外部事件（按任务 triggers 规则匹配并唤醒） */
export async function ingestMissionEvent(input: {
  event: string
  payload?: unknown
  source?: string
}): Promise<{ ok: boolean; error?: string; triggered?: string[]; matched?: number }> {
  const data = await request<{
    ok?: boolean
    error?: string
    triggered?: string[]
    matched?: number
  }>('POST', '/api/events', { body: input })
  return {
    ok: data.ok !== false,
    error: data.error,
    triggered: data.triggered || [],
    matched: data.matched || 0,
  }
}
