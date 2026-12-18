import { create } from 'zustand'
import { fetchConfig, saveConfig as saveConfigRemote, patchConfig } from './api'

export interface Choice {
  id: string
  icon: string
  title: string
  desc: string
  time: string
}

export interface ToolStep {
  name: string
  args?: Record<string, unknown>
  result?: string
  ok?: boolean
  status: 'running' | 'done'
}

export interface Message {
  role: string
  content: string
  choices?: Choice[]
  tools?: ToolStep[]
  // 历史会话透传字段（后端 ChatMessage 索引签名原样保存）：中断/报错会话的磁盘数据里存在
  tool_calls?: Array<{
    id?: string
    name?: string
    function?: { name: string; arguments: string }
  }>
  tool_call_id?: string
}

export interface ModelEntry {
  id: string
  provider: string
  label: string
  baseUrl: string
  apiKey: string
  model: string
  /** 该提供商+密钥下获取到的全部模型 id（同一配置内可切换模型名） */
  models?: string[]
  capabilities?: string[]
  category?: string
}

export interface AppConfig {
  // 当前选中模型的 id，指向 models 里某个 entry；发 chat / 测试连接时按 id 派生
  activeModelId: string
  temperature: number
  workspace: string
  workspaceFiles: string[]
  folderWorkspace: string
  webWorkspace: string
  activeSkills: string[]
  /** 当前内化专家 id（单一专家；非空时后端忽略 activeSkills 并注入内化手册） */
  expertId: string
  /** 专家自动进化：对话出现错误/用户纠正信号时后台带评测门禁进化（需专家有评测用例） */
  expertAutoEvolve: boolean
  systemPrompt: string
  roleId: string | null
  models: ModelEntry[]
  memoryMode: 'off' | 'basic' | 'summary'
  memoryTurns: number
  /** 上下文窗口 token 上限（可选；空/0 = 后端按提供商目录自动推导，用于循环顶部压缩触发阈值） */
  contextWindow?: number
  /** 上下文管理方式：auto=阈值自动压缩（默认）；model=模型自管（实验） */
  contextMode?: 'auto' | 'model'
  /** 权限模式：default 逐条询问 / auto 分类器放行 / bypass 全放行 / plan 只读集 */
  permissionMode: 'default' | 'auto' | 'bypass' | 'plan'
  sessionId: string
  /** 工作模式：左侧输入文档（工作区相对路径），持久化 */
  workInputPath?: string
  setupCompleted: boolean
}

export interface AppState {
  messages: Message[]
  config: AppConfig
  dark: boolean
  streaming: boolean
  backendReady: boolean
  bootstrapped: boolean
  setConfig: (c: Partial<AppConfig>) => void
  bootstrapConfig: () => Promise<void>
  addMessage: (m: Message) => void
  setMessages: (msgs: Message[]) => void
  appendToken: (token: string) => void
  updateLastMessage: (content: string, choices?: Choice[]) => void
  appendToolStep: (step: ToolStep) => void
  updateLastToolStep: (patch: Partial<ToolStep>) => void
  finalizeRunningTools: () => void
  toggleDark: () => void
  setStreaming: (s: boolean) => void
  setBackendReady: (r: boolean) => void
  resetMessages: () => void
}

function defaultConfig(): AppConfig {
  return {
    activeModelId: 'openai-gpt4o',
    temperature: 0.7,
    workspace: '',
    workspaceFiles: [],
    folderWorkspace: '',
    webWorkspace: '',
    activeSkills: [],
    expertId: '',
    expertAutoEvolve: false,
    systemPrompt: '',
    roleId: null,
    models: [],
    memoryMode: 'basic',
    memoryTurns: 20,
    contextMode: 'auto',
    // 空串表示「尚未绑定会话」：首次发消息时懒生成，避免每次启动凭空生成新 UUID
    // 导致 bootstrap 拉不回旧 sessionId 时历史对话「找不到」
    sessionId: '',
    workInputPath: '',
    setupCompleted: false,
    permissionMode: 'default',
  }
}

// 派生当前生效模型：发 chat / 测试连接 / 用量显示都走这里，单一数据源
export function getActiveModel(config: AppConfig): ModelEntry | undefined {
  return config.models.find((m) => m.id === config.activeModelId)
}

// 老配置迁移：顶层 provider/baseUrl/apiKey/model 已废弃，改用 activeModelId 索引 models
// 删除老字段并根据老顶层值反查 activeModelId，保证升级后「当前模型」不丢
function migrateLegacyConfig(saved: Record<string, unknown>): Partial<AppConfig> {
  const cfg: Record<string, unknown> = { ...saved }
  const legacyProvider = cfg.provider
  const legacyModel = cfg.model
  // 清理老顶层字段（无论是否迁移成功都丢弃，避免残留）
  delete cfg.provider
  delete cfg.baseUrl
  delete cfg.apiKey
  delete cfg.model
  if (!cfg.activeModelId) {
    const models = (cfg.models || []) as ModelEntry[]
    if (legacyProvider && legacyModel) {
      const match = models.find((m) => m.provider === legacyProvider && m.model === legacyModel)
      cfg.activeModelId = match?.id ?? models[0]?.id ?? ''
    } else {
      cfg.activeModelId = models[0]?.id ?? ''
    }
  }
  return cfg as Partial<AppConfig>
}

// 规范化：丢弃任何残留的老顶层字段，并确保 activeModelId 指向真实存在的模型
function normalizeConfig(cfg: AppConfig): AppConfig {
  const dirty = cfg as unknown as Record<string, unknown>
  delete dirty.provider
  delete dirty.baseUrl
  delete dirty.apiKey
  delete dirty.model
  // T0.5 死配置清理：webSearch 三字段已删除（后端仅 DDG 实现，无引擎概念），
  // 老配置文件残留的字段在此剥离，避免死字段回流
  delete dirty.webSearchEnabled
  delete dirty.webSearchEngine
  delete dirty.webSearchApiKey
  if (!cfg.models.find((m) => m.id === cfg.activeModelId)) {
    cfg.activeModelId = cfg.models[0]?.id ?? ''
  }
  return cfg
}

function loadConfig(): AppConfig {
  const base = defaultConfig()
  try {
    const saved = localStorage.getItem('moe-config')
    if (saved) return normalizeConfig({ ...base, ...migrateLegacyConfig(JSON.parse(saved)) })
  } catch (e) {
    console.warn('[store] failed to load config:', e)
  }
  return base
}

// 本地缓存：立即写入，保证离线/启动时可快速渲染
function saveLocal(config: AppConfig) {
  try {
    localStorage.setItem('moe-config', JSON.stringify(config))
  } catch (e) {
    console.warn('[store] failed to save local config:', e)
  }
}

// 后端磁盘持久化：防抖写入，避免高频 setConfig 打满请求；
// origin 无关，dev/prod 共享同一份配置
let remoteSaveTimer: ReturnType<typeof setTimeout> | null = null
// 累积 setConfig 的脏字段，定时批量 PATCH 到后端，避免高频写且支持字段级合并
let pendingPatch: Record<string, unknown> = {}

function scheduleRemoteSave() {
  if (remoteSaveTimer) clearTimeout(remoteSaveTimer)
  remoteSaveTimer = setTimeout(() => {
    remoteSaveTimer = null
    const patch = pendingPatch
    if (Object.keys(patch).length === 0) return
    pendingPatch = {}
    patchConfig(patch).catch((e) => {
      // 失败时把 patch 合并回 pendingPatch，下次重试
      pendingPatch = { ...patch, ...pendingPatch }
      console.warn('[store] remote config patch failed:', e)
    })
  }, 600)
}

// 页面隐藏/关闭时强制 flush：把防抖队列里的待写立即落盘，避免「setConfig 后 600ms 内关页面」丢写
export function flushRemoteSave() {
  if (remoteSaveTimer) {
    clearTimeout(remoteSaveTimer)
    remoteSaveTimer = null
  }
  const patch = pendingPatch
  if (Object.keys(patch).length === 0) return
  pendingPatch = {}
  patchConfig(patch).catch((e) => {
    pendingPatch = { ...patch, ...pendingPatch }
    console.warn('[store] remote config flush failed:', e)
  })
}

// 剔除 undefined 字段，用于 bootstrap 合并时「remote 已定义字段优先，否则 local，否则 default」
// 用 `extends object` 而非 `Record<string, unknown>`，避免具名 interface（无 index signature）无法传入
function stripUndefined<T extends object>(obj: T): Partial<T> {
  const out: Record<string, unknown> = {}
  const src = obj as Record<string, unknown>
  for (const k of Object.keys(src)) {
    if (src[k] !== undefined) out[k] = src[k]
  }
  return out as Partial<T>
}

export const useStore = create<AppState>((set, get) => ({
  messages: [],
  config: loadConfig(),
  dark: window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false,
  streaming: false,
  backendReady: false,
  bootstrapped: false,

  setConfig: (c) =>
    set((s) => {
      const next = { ...s.config, ...c }
      saveLocal(next)
      if (s.bootstrapped) {
        // 累积脏字段，定时 PATCH 到后端（字段级合并，避免并发覆盖）
        pendingPatch = { ...pendingPatch, ...c }
        scheduleRemoteSave()
      }
      return { config: next }
    }),

  // 后端就绪后拉取磁盘配置：remote 已定义字段优先，否则 local，否则 default；
  // 合并后回写后端补全缺失字段（bootstrap 期间 bootstrapped=false，scheduleRemoteSave 被门禁挡住，无并发，PUT 安全）
  bootstrapConfig: async () => {
    if (get().bootstrapped) return
    try {
      const remote = (await fetchConfig()) as Partial<AppConfig>
      const base = defaultConfig()
      const local = get().config
      console.log(
        '[store] bootstrap: remote keys=',
        Object.keys(remote || {}).length,
        'setupCompleted=',
        remote?.setupCompleted,
        'activeModelId=',
        remote?.activeModelId
      )
      if (remote && Object.keys(remote).length > 0) {
        const merged = normalizeConfig({
          ...base,
          ...stripUndefined(local),
          ...stripUndefined(remote),
        } as AppConfig)
        saveLocal(merged)
        // 回写后端：把 remote 缺失但 local/default 有的字段补回去
        saveConfigRemote({ ...merged }).catch((e) =>
          console.warn('[store] bootstrap config writeback failed:', e)
        )
        set({ config: merged, bootstrapped: true })
        console.log(
          '[store] bootstrap: merged setupCompleted=',
          merged.setupCompleted,
          'bootstrapped=true'
        )
      } else {
        // 首次：把本地缓存写入后端磁盘
        console.log('[store] bootstrap: remote EMPTY, keeping local (NOT overwriting backend)')
        saveLocal(local)
        // 注意：不主动 PUT 覆盖后端——避免 fetchConfig 偶发返回空时把后端已有设置擦成默认值
        set({ bootstrapped: true })
      }
    } catch (e) {
      console.warn('[store] bootstrap failed, keep local config:', e)
      set({ bootstrapped: true })
    }
  },

  addMessage: (m) => set((s) => ({ messages: [...s.messages, m] })),
  setMessages: (msgs) => set({ messages: msgs }),
  appendToken: (token) =>
    set((s) => {
      const msgs = s.messages
      if (msgs.length === 0) return s
      const last = msgs[msgs.length - 1]
      return { messages: [...msgs.slice(0, -1), { ...last, content: last.content + token }] }
    }),
  updateLastMessage: (content, choices) =>
    set((s) => {
      const msgs = [...s.messages]
      if (msgs.length > 0) msgs[msgs.length - 1] = { ...msgs[msgs.length - 1], content, choices }
      return { messages: msgs }
    }),
  appendToolStep: (step) =>
    set((s) => {
      const msgs = s.messages
      if (msgs.length === 0) return s
      const last = msgs[msgs.length - 1]
      return { messages: [...msgs.slice(0, -1), { ...last, tools: [...(last.tools || []), step] }] }
    }),
  updateLastToolStep: (patch) =>
    set((s) => {
      const msgs = s.messages
      if (msgs.length === 0) return s
      const last = msgs[msgs.length - 1]
      const tools = last.tools ? [...last.tools] : []
      if (tools.length > 0) tools[tools.length - 1] = { ...tools[tools.length - 1], ...patch }
      return { messages: [...msgs.slice(0, -1), { ...last, tools }] }
    }),
  finalizeRunningTools: () =>
    set((s) => {
      const msgs = s.messages
      if (msgs.length === 0) return s
      const last = msgs[msgs.length - 1]
      if (!last.tools) return s
      const tools = last.tools.map((t) =>
        t.status === 'running'
          ? { ...t, status: 'done' as const, ok: t.ok ?? false, result: t.result || '(已中断)' }
          : t
      )
      return { messages: [...msgs.slice(0, -1), { ...last, tools }] }
    }),
  toggleDark: () =>
    set((s) => {
      const next = !s.dark
      document.documentElement.classList.toggle('dark', next)
      return { dark: next }
    }),
  setStreaming: (s) => set({ streaming: s }),
  setBackendReady: (r) => set({ backendReady: r }),
  resetMessages: () => set({ messages: [] }),
}))
