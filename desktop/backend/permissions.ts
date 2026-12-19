// Layer 5 — 权限子系统（见 TURN-BASED-LOOP.md §10）
// 决策链：硬规则（任何模式不可绕过）→ 规则引擎/缓存 → 按模式分支（bypass/plan/auto/default）
// 规则持久化 ~/.moe-agent/permissions.json（原子写复用 store/io）
// auto 模式 classifier：单次 completion（temp 0，max_tokens 10，超时 5s），失败回退 ask
import os from 'os'
import path from 'path'
import { randomUUID } from 'crypto'
import { readJson, writeJson } from './store/io'
import { getLLM } from './models/llm'
import { getReadonlyTools, getPlanSafeTools } from './tools/registry'
import type { BeforeToolCallResult, PermissionMode, ToolDef } from './types'

export type Decision = 'allow' | 'ask' | 'deny'
export type WaitResult = Decision | 'timeout'

export interface Rule {
  tool: string
  pattern: string
  decision: Decision
  count: number
  lastUsed: string | null
  /** 规则内容描述（可持久化，UI 展示与审计用） */
  ruleContent?: string
  /** 来源分层：manual（用户弹窗选择）/ auto-deny（denialTracking 连续拒绝自动生成）/ plan（exit_plan_mode 批准的 allowedPrompts） */
  source?: 'manual' | 'auto-deny' | 'plan'
}

// T2.3 denialTracking：同一 tool|pattern 连续拒绝 N 次 → 自动写入 deny 规则（不再反复打扰）
export const DENY_TRACK_THRESHOLD = 3

export interface PermissionRequest {
  requestId: string
  toolCallId: string
  toolName: string
  args: unknown
  reason: string
}

export interface DecideResult {
  decision: Decision
  reason: string
  pattern?: string
}

const DEFAULT_RULES_PATH = path.join(os.homedir(), '.moe-agent', 'permissions.json')
const REQUEST_TIMEOUT_MS = 60_000
const CLASSIFIER_TIMEOUT_MS = 5_000

// 硬规则：删除类/危险命令（§10.1 ①）
const DANGER_RE =
  /\b(rm\b|rmdir|del\b|erase|format|mkfs|fdisk|shred|dd\b|mv\b(?!.*\.git)|truncate\s+-s)/i

// P0-1 命令注入检测：这些结构允许在命令内嵌套执行任意命令，或让
// 白名单前缀（git status / echo 等）后追加危险操作（git status && rm -rf /）。
// 命中即强制 ask（任何模式不可绕过，包括 bypass），规则引擎显式记忆优先。
export function hasCommandInjection(command: string): boolean {
  const c = (command || '').trim()
  if (!c) return false
  if (c.includes('`')) return true // 反引号命令替换
  if (c.includes('$(')) return true // $(...) 命令替换（含 $(( 算术的保守拦截）
  if (/&&|\|\|/.test(c)) return true // 逻辑链：白名单前缀后追加命令
  if (/;/.test(c)) return true // 分号分隔多条命令
  if (/[|]/.test(c)) return true // 管道：结果可被任意命令消费
  if (/[>]/.test(c)) return true // 重定向：覆盖/追加任意文件
  return false
}

export function isDangerousCommand(command: string): boolean {
  const c = (command || '').trim().toLowerCase()
  if (!c) return false
  if (DANGER_RE.test(c)) return true
  return (
    c.includes('git reset --hard') ||
    c.includes('清空') ||
    c.includes('清掉') ||
    c.includes('格式化') ||
    c.includes('wipe') ||
    c.includes('--force') ||
    c.includes(' -f ') ||
    c.startsWith('rm ')
  )
}

// 硬规则：路径越界（文件工具 path/file_path/dir/root 解析后不在 workspace 内）
const PATH_ARG_KEYS = ['path', 'file_path', 'dir', 'root']
export function hasPathEscape(args: Record<string, unknown>, workspace: string): boolean {
  if (!workspace) return false
  const base = path.resolve(workspace)
  for (const key of PATH_ARG_KEYS) {
    const raw = args[key]
    if (typeof raw !== 'string' || !raw) continue
    if (raw.includes('*') || raw.includes('?')) continue
    const full = path.resolve(base, raw)
    if (full !== base && !full.startsWith(base + path.sep)) return true
  }
  return false
}

// P0-2 bypass 免疫路径：写类操作命中以下敏感目录时，即使 bypass 模式也强制 ask。
// 与 Claude Code bypass 免疫检查同思路：git 内部与代理自身数据目录永不受 AI 直接改写。
// 判定优先工具级 getPath（精确路径），写类工具兜底扫描 file_path 参数（任意层级段）。
const BYPASS_IMMUNE_DIRS = new Set(['.git', '.moe-agent', '.moe', '.pi'])
const WRITE_TOOLS_WITH_FILE_PATH = new Set(['write_file', 'edit_file', 'notebook_edit'])
export function isBypassImmune(toolDef: ToolDef, args: Record<string, unknown>): boolean {
  let p: unknown = null
  if (toolDef.getPath) {
    p = toolDef.getPath(args)
  } else if (WRITE_TOOLS_WITH_FILE_PATH.has(toolDef.name)) {
    p = args.file_path
  }
  if (typeof p !== 'string' || !p) return false
  const norm = p.replace(/\\/g, '/')
  for (const seg of norm.split('/')) {
    if (BYPASS_IMMUNE_DIRS.has(seg)) return true
  }
  return false
}

// 工作区内 read/write/edit 与白名单命令视为安全（§10.1 ②）
const SAFE_FILE_TOOLS = new Set([
  'read_file',
  'list_files',
  'write_file',
  'grep',
  'glob',
  'web_fetch',
  'web_search',
  'fetch_url',
  'notebook_edit',
  'task_create',
  'task_update',
  'ask_user',
  'screenshot',
  'git_status',
  'git_diff',
  'git_log',
])
const SAFE_COMMANDS = [
  'git status',
  'git diff',
  'git log',
  'git branch',
  'git fetch',
  'git remote',
  'ls',
  'dir',
  'pwd',
  'echo',
  'cat ',
  'type ',
  'find ',
  'where ',
  'help',
  'cls',
  'clear',
]

// plan 模式只读集（§10.1 ③）——显式覆盖，运行时与工具元数据推导合并
// ask_user 无条件 allow（§4.3），纳入使 plan 模式同样放行
const READONLY_TOOLS = new Set([
  'read_file',
  'list_files',
  'grep',
  'glob',
  'web_fetch',
  'web_search',
  'fetch_url',
  'search_web',
  'ask_user',
  'screenshot',
  'git_status',
  'git_diff',
  'git_log',
])

// 阶段 0：元数据推导合并 = 显式覆盖 ∪ 工具元数据（planSafe / 搜索类）
function mergedReadonlyTools(): Set<string> {
  const s = new Set(READONLY_TOOLS)
  for (const n of getReadonlyTools()) s.add(n)
  return s
}

function mergedSafeFileTools(): Set<string> {
  const s = new Set(SAFE_FILE_TOOLS)
  for (const n of getReadonlyTools()) s.add(n)
  return s
}

function mergedPlanSafeTools(): Set<string> {
  const s = new Set(READONLY_TOOLS)
  for (const n of getPlanSafeTools()) s.add(n)
  return s
}

export function commandOf(toolName: string, args: Record<string, unknown>): string {
  if (toolName === 'bash' || toolName === 'powershell' || toolName === 'shell') {
    const cmd = args.command || args.cmd
    if (typeof cmd === 'string') return cmd
  }
  return ''
}

// §10.3 缓存/规则 pattern：命令取前两个词 + *，其余工具名 + *
export function patternForTool(toolName: string, args: Record<string, unknown>): string {
  const command = commandOf(toolName, args).trim()
  // 非命令工具（read_file/write_file 等）commandOf 返回空串，
  // ''.split(/\s+/) 会得到 ['']，必须显式回退到工具名，否则 pattern 变成 '*' 匹配一切
  if (!command) return toolName + '*'
  const words = command.split(/\s+/)
  if (words.length >= 2) return words.slice(0, 2).join(' ') + '*'
  return words[0] + '*'
}

function ruleMatches(rule: Rule, toolName: string, args: Record<string, unknown>): boolean {
  if (rule.tool !== toolName) return false
  const command = commandOf(toolName, args)
  if (!command) return rule.pattern === toolName + '*'
  if (rule.pattern.endsWith('*')) {
    return command.startsWith(rule.pattern.slice(0, -1))
  }
  return command.startsWith(rule.pattern)
}

export interface PermissionManagerOptions {
  rulesPath?: string
  llm?: { provider?: string; base_url?: string; api_key?: string; model?: string }
  requestTimeoutMs?: number
}

export class PermissionManager {
  private rulesPath: string
  private rules: Rule[] = []
  private llmConfig?: { provider?: string; base_url?: string; api_key?: string; model?: string }
  private requestTimeoutMs: number
  private cache = new Map<string, Decision>()
  private classifierCache = new Map<string, Decision>()
  // T2.3 denialTracking：tool|pattern → 连续拒绝次数（达到阈值自动落 deny 规则）
  private denialCounts = new Map<string, number>()
  private pending = new Map<
    string,
    { resolve: (r: WaitResult) => void; timer: NodeJS.Timeout; toolName: string; pattern: string }
  >()

  constructor(opts: PermissionManagerOptions = {}) {
    this.rulesPath = opts.rulesPath || DEFAULT_RULES_PATH
    this.llmConfig = opts.llm
    this.requestTimeoutMs = opts.requestTimeoutMs ?? REQUEST_TIMEOUT_MS
    this.rules = this.loadRules()
  }

  private loadRules(): Rule[] {
    const data = readJson<{ version?: number; rules?: Rule[] }>(this.rulesPath, {})
    return Array.isArray(data.rules) ? data.rules : []
  }

  private saveRules(): void {
    writeJson(this.rulesPath, { version: 1, rules: this.rules })
  }

  getRules(): Rule[] {
    return [...this.rules]
  }

  // 弹窗"记住我的选择" → 写入规则文件（危险模式保留 ask 记录，允许用户手动改）
  // T2.6 source 扩展 'plan'：exit_plan_mode 批准的 allowedPrompts 批量写入；clearPlanRules 一次性清空
  rememberRule(
    toolName: string,
    pattern: string,
    decision: Decision,
    command = '',
    ruleContent = '',
    source: 'manual' | 'auto-deny' | 'plan' = 'manual'
  ): void {
    const existing = this.rules.find((r) => r.tool === toolName && r.pattern === pattern)
    const dangerous = isDangerousCommand(command)
    if (existing) {
      if (existing.decision !== 'ask') existing.decision = decision
      if (ruleContent) existing.ruleContent = ruleContent
      existing.lastUsed = new Date().toISOString()
      // T2.6：plan 规则覆盖原 source（manual → plan 升级语义）
      if (source === 'plan') existing.source = 'plan'
    } else {
      this.rules.push({
        tool: toolName,
        pattern,
        decision: dangerous ? 'ask' : decision,
        count: 0,
        lastUsed: new Date().toISOString(),
        ruleContent: ruleContent || undefined,
        source,
      })
    }
    this.saveRules()
  }

  // T2.6 清空 source:'plan' 的所有规则（会话结束 / 进入新 plan 时调用）
  // 返回清除条数；命中缓存也清空（避免 plan 规则失效后仍放行）
  clearPlanRules(): number {
    const before = this.rules.length
    this.rules = this.rules.filter((r) => r.source !== 'plan')
    const removed = before - this.rules.length
    if (removed > 0) {
      this.saveRules()
      this.cache.clear()
    }
    return removed
  }

  // T2.3 denialTracking：用户拒绝 → 计数；达到阈值自动落 deny 规则（返回是否生成）
  trackDenialByPattern(toolName: string, pattern: string): boolean {
    // 已存在 deny 规则（自动或手动）→ 已是拒绝态，直接返回 true 不重复计数
    if (this.rules.some((r) => r.tool === toolName && r.pattern === pattern && r.decision === 'deny')) return true
    const key = `${toolName}|${pattern}`
    const n = (this.denialCounts.get(key) || 0) + 1
    this.denialCounts.set(key, n)
    if (n < DENY_TRACK_THRESHOLD) return false
    this.rules.push({
      tool: toolName,
      pattern,
      decision: 'deny',
      count: 0,
      lastUsed: new Date().toISOString(),
      ruleContent: '连续拒绝 ' + n + ' 次自动降级（denialTracking）',
      source: 'auto-deny',
    })
    this.saveRules()
    this.denialCounts.delete(key)
    return true
  }

  // 用户放行/请求被批准 → 中断连续拒绝计数
  trackApprovalByPattern(toolName: string, pattern: string): void {
    this.denialCounts.delete(`${toolName}|${pattern}`)
  }

  // 连续拒绝计数（测试/UI 用）
  getDenialCount(toolName: string, pattern: string): number {
    return this.denialCounts.get(`${toolName}|${pattern}`) || 0
  }

  // T2.3 三桶排序：deny > allow > ask（同 tool+pattern 多规则时 deny 桶压过其余；同桶内按最近使用）
  private ruleHit(toolName: string, args: Record<string, unknown>): { decision: Decision; pattern: string } | null {
    const matches = this.rules
      .filter((r) => ruleMatches(r, toolName, args))
      .sort((a, b) => {
        const rank = { deny: 0, allow: 1, ask: 2 } as Record<Decision, number>
        if (rank[a.decision] !== rank[b.decision]) return rank[a.decision] - rank[b.decision]
        if (!a.lastUsed && !b.lastUsed) return 0
        if (!a.lastUsed) return 1
        if (!b.lastUsed) return -1
        return b.lastUsed.localeCompare(a.lastUsed)
      })
    const hit = matches[0]
    if (!hit) return null
    hit.count++
    hit.lastUsed = new Date().toISOString()
    this.saveRules()
    return { decision: hit.decision, pattern: hit.pattern }
  }

  private cacheHit(toolName: string, args: Record<string, unknown>): Decision | null {
    const pattern = patternForTool(toolName, args)
    return this.cache.get(`${toolName}|${pattern}`) ?? null
  }

  private cacheSet(toolName: string, args: Record<string, unknown>, decision: Decision): void {
    this.cache.set(`${toolName}|${patternForTool(toolName, args)}`, decision)
  }

  /**
   * 决策链（§10.1）：
   * ① 硬规则（任何模式不可绕过）：危险命令/路径越界 → ask；toolDef.checkPermissions deny → deny
   * ② 规则引擎：缓存命中 / 规则文件命中 → 决策；工作区内 read/write/edit 与白名单命令 → allow 并缓存
   * ③ 模糊地带：bypass → allow；plan → 只读 allow 否则 ask；auto → ask（由 hook 走 classifier）；default → ask
   */
  decide(toolDef: ToolDef, args: Record<string, unknown>, mode: PermissionMode, workspace?: string): DecideResult {
    const name = toolDef.name
    const command = commandOf(name, args)

    // ① 硬规则
    if (toolDef.checkPermissions) {
      const cp = toolDef.checkPermissions(args)
      if (cp === 'deny') return { decision: 'deny', reason: `tool declares unavailable: ${name}` }
      if (cp === 'ask') return { decision: 'ask', reason: `tool requests approval: ${name}` }
      if (cp === 'allow') return { decision: 'allow', reason: `tool self-allows: ${name}` }
    }
    if (isDangerousCommand(command)) return { decision: 'ask', reason: 'dangerous operation detected' }
    if (hasPathEscape(args, workspace || '')) return { decision: 'ask', reason: 'path escapes workspace' }
    // 阶段 0：工具级 getPath 精确路径判定（取代猜参数；缺省回落 hasPathEscape）
    if (toolDef.getPath) {
      const p = toolDef.getPath(args)
      if (p && workspace) {
        const base = path.resolve(workspace)
        const full = path.resolve(base, p)
        if (full !== base && !full.startsWith(base + path.sep)) {
          return { decision: 'ask', reason: 'path escapes workspace' }
        }
      }
    }
    // ②.0 bypass 免疫路径（P0-2）：敏感路径任何模式不可绕过（含 bypass），
    // 且先于 isSafeOperation/规则引擎——免疫目录永不因静态白名单/显式记忆放行
    if (mode === 'bypass' && isBypassImmune(toolDef, args)) {
      return { decision: 'ask', reason: 'bypass-immune sensitive path' }
    }
    // ②.1 命令注入检测（P0-1）：白名单前缀绕过防护 + 嵌套执行拦截。
    // 高于规则引擎与静态白名单：用户显式记住的是"命令前缀意图"，注入组合显然超出意图
    if (command && hasCommandInjection(command)) {
      return { decision: 'ask', reason: 'command injection pattern detected' }
    }

    // ② 规则引擎 + 缓存（注入命令已提前拦截，缓存只存非注入决策）
    const cached = this.cacheHit(name, args)
    if (cached) return { decision: cached, reason: 'cached decision', pattern: patternForTool(name, args) }
    const rule = this.ruleHit(name, args)
    if (rule) return { decision: rule.decision, reason: 'matched saved rule', pattern: rule.pattern }
    if (mode !== 'plan' && this.isSafeOperation(name, args, workspace)) {
      this.cacheSet(name, args, 'allow')
      return { decision: 'allow', reason: 'safe operation within workspace' }
    }
    // ②.5 只读判定自动放行（bash 的 git status/ls/pwd 等，CC bashToolHasPermission 同款）
    if (toolDef.isReadOnly?.(args)) {
      this.cacheSet(name, args, 'allow')
      return { decision: 'allow', reason: 'read-only operation' }
    }

    // ③ 模式分支
    if (mode === 'bypass') return { decision: 'allow', reason: 'bypass mode' }
    if (mode === 'plan') {
      return mergedPlanSafeTools().has(name)
        ? { decision: 'allow', reason: 'plan mode read-only' }
        : { decision: 'ask', reason: 'plan mode requires approval for write/execute' }
    }
    if (mode === 'auto') return { decision: 'ask', reason: 'classifier will decide' }
    return { decision: 'ask', reason: 'requires user approval' }
  }

  // 工作区内读写 + 白名单命令 → 安全
  private isSafeOperation(name: string, args: Record<string, unknown>, workspace?: string): boolean {
    if (mergedSafeFileTools().has(name)) return true
    if (workspace && hasPathEscape(args, workspace)) return false
    const command = commandOf(name, args)
    if (!command) return false
    return SAFE_COMMANDS.some((w) => command.startsWith(w))
  }

  // §10.3 auto 模式 classifier：单次 completion，输出 allow/ask，失败/超时回退 ask
  async classify(toolName: string, args: Record<string, unknown>): Promise<Decision> {
    const pattern = patternForTool(toolName, args)
    const key = `${toolName}|${pattern}`
    const cached = this.classifierCache.get(key)
    if (cached) return cached
    if (!this.llmConfig) return 'ask'
    const prompt =
      `You approve tool calls for a personal coding assistant. ` +
      `Reply with ONLY "allow" or "ask".\n` +
      `Tool: ${toolName}\n` +
      `Arguments: ${JSON.stringify(args).slice(0, 500)}\n` +
      `Danger keywords hit: ${isDangerousCommand(commandOf(toolName, args)) ? 'yes' : 'none'}`
    let decision: Decision = 'ask'
    try {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), CLASSIFIER_TIMEOUT_MS)
      try {
        const llm = getLLM({ ...this.llmConfig, temperature: 0, max_tokens: 10 })
        let out = ''
        for await (const event of llm.astream([{ role: 'user', content: prompt }], undefined, controller.signal)) {
          if (event.type === 'token') out += event.content
        }
        const v = out.trim().toLowerCase()
        if (v.startsWith('allow')) decision = 'allow'
      } finally {
        clearTimeout(timer)
      }
    } catch (_e) {
      decision = 'ask'
    }
    this.classifierCache.set(key, decision)
    return decision
  }

  // 循环侧 await 用户决策（§10.4，默认 60s 超时 → timeout）
  wait(requestId: string): Promise<WaitResult> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId)
        resolve('timeout')
      }, this.requestTimeoutMs)
      const ctx = this.pendingCtx.get(requestId)
      this.pending.set(requestId, {
        resolve,
        timer,
        toolName: ctx?.toolName || '',
        pattern: ctx?.pattern || '',
      })
      this.pendingCtx.delete(requestId)
    })
  }

  private pendingCtx = new Map<string, { toolName: string; pattern: string }>()

  // ask_user 等工具内发起请求时的广播通道（chat.ts 装配时注册，转发到 permission_request 事件）
  private externalOnRequest: ((req: PermissionRequest) => void) | null = null

  setExternalOnRequest(cb: ((req: PermissionRequest) => void) | null): void {
    this.externalOnRequest = cb
  }

  /** ask_user 工具用：注册请求 + 广播弹窗（无广播通道时 wait 会自然超时回退） */
  broadcastRequest(req: PermissionRequest): void {
    this.externalOnRequest?.(req)
  }

  // 发射请求前登记上下文（tool/pattern 用于 remember）
  registerRequest(requestId: string, toolName: string, args: Record<string, unknown>): void {
    this.pendingCtx.set(requestId, { toolName, pattern: patternForTool(toolName, args) })
  }

  // 传输层响应：HTTP POST /api/permission / IPC call POST /api/permission
  respond(requestId: string, allow: boolean, remember: boolean): boolean {
    const entry = this.pending.get(requestId)
    if (!entry) return false
    clearTimeout(entry.timer)
    this.pending.delete(requestId)
    const decision: Decision = allow ? 'allow' : 'deny'
    entry.resolve(decision)
    // T2.3 denialTracking：用请求时登记的 tool/pattern（与 rememberRule 同源）
    if (allow) this.trackApprovalByPattern(entry.toolName, entry.pattern)
    else this.trackDenialByPattern(entry.toolName, entry.pattern)
    if (remember && entry.toolName) this.rememberRule(entry.toolName, entry.pattern, decision)
    return true
  }

  // 注册的请求是否还在等待（供测试/调试）
  hasPending(): boolean {
    return this.pending.size > 0
  }
}

// ===== 权限 hook：接到 pipeline 的 beforeToolCall（§10.4）=====

export interface PermissionHookOptions {
  mode: PermissionMode
  /** 动态模式引用：提供后每次决策读取 modeRef.current（Layer 6 plan mode 切换权限模式用） */
  modeRef?: { current: PermissionMode }
  tools: ToolDef[]
  workspace?: string
  onRequest: (req: PermissionRequest) => void
}

export function createPermissionHook(
  manager: PermissionManager,
  opts: PermissionHookOptions
): (ctx: { toolCall: { id: string; name: string; args: unknown }; messages: unknown[] }, signal?: AbortSignal) => Promise<BeforeToolCallResult | undefined> {
  return async (ctx, signal) => {
    const toolDef = opts.tools.find((t) => t.name === ctx.toolCall.name)
    if (!toolDef) return undefined
    const args = (ctx.toolCall.args || {}) as Record<string, unknown>
    const mode = opts.modeRef?.current ?? opts.mode
    const { decision, reason } = manager.decide(toolDef, args, mode, opts.workspace)
    if (decision === 'allow') return { permission: 'allow' }
    if (decision === 'deny') return { permission: 'deny', reason }

    // ask：auto 模式走 classifier（不弹窗，§10.4）；default/plan 弹窗
    if (mode === 'auto') {
      const c = await manager.classify(toolDef.name, args)
      if (c === 'allow') {
        manager.rememberRule(toolDef.name, patternForTool(toolDef.name, args), 'allow')
        return { permission: 'allow' }
      }
      return { permission: 'deny', reason: 'classifier suggested asking; use bypass mode to auto-allow' }
    }

    const requestId = randomUUID()
    manager.registerRequest(requestId, toolDef.name, args)
    opts.onRequest({
      requestId,
      toolCallId: ctx.toolCall.id,
      toolName: toolDef.name,
      args,
      reason,
    })
    const resp = await manager.wait(requestId)
    if (signal?.aborted || resp === 'timeout') {
      return { permission: 'deny', reason: resp === 'timeout' ? 'permission request timed out' : 'aborted' }
    }
    if (resp === 'allow') return { permission: 'allow' }
    return { permission: 'deny', reason: 'denied by user' }
  }
}

// ===== 模块级单例（供传输层/router 复用，跨会话共享 pending）=====

let _shared: PermissionManager | null = null

export function getPermissionManager(): PermissionManager {
  if (!_shared) _shared = new PermissionManager({})
  return _shared
}

export function respondPermission(requestId: string, allow: boolean, remember: boolean): boolean {
  return getPermissionManager().respond(requestId, allow, remember)
}

export { DEFAULT_RULES_PATH, REQUEST_TIMEOUT_MS }
