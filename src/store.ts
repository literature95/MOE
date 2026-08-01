import { create } from 'zustand'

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
  role: 'user' | 'assistant'
  content: string
  choices?: Choice[]
  tools?: ToolStep[]
}

export interface ModelEntry {
  id: string
  provider: string
  label: string
  baseUrl: string
  apiKey: string
  model: string
  capabilities?: string[]
  category?: string
}

export interface AppConfig {
  provider: string
  baseUrl: string
  apiKey: string
  model: string
  temperature: number
  workspace: string
  workspaceFiles: string[]
  folderWorkspace: string
  webWorkspace: string
  activeSkills: string[]
  systemPrompt: string
  roleId: string | null
  models: ModelEntry[]
  memoryMode: 'off' | 'basic' | 'summary'
  memoryTurns: number
  webSearchEnabled: boolean
  webSearchEngine: string
  webSearchApiKey: string
  sessionId: string
}

interface AppState {
  messages: Message[]
  config: AppConfig
  dark: boolean
  streaming: boolean
  backendReady: boolean
  setConfig: (c: Partial<AppConfig>) => void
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
    provider: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: '',
    model: 'gpt-4o',
    temperature: 0.7,
    workspace: '',
    workspaceFiles: [],
    folderWorkspace: '',
    webWorkspace: '',
    activeSkills: [],
    systemPrompt: '',
    roleId: null,
    models: [
      {
        id: 'openai-gpt4o',
        provider: 'openai',
        label: 'OpenAI',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: '',
        model: 'gpt-4o',
      },
      {
        id: 'openai-gpt4o-mini',
        provider: 'openai',
        label: 'OpenAI',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: '',
        model: 'gpt-4o-mini',
      },
      {
        id: 'deepseek-chat',
        provider: 'deepseek',
        label: 'DeepSeek',
        baseUrl: 'https://api.deepseek.com',
        apiKey: '',
        model: 'deepseek-chat',
      },
    ],
    memoryMode: 'basic',
    memoryTurns: 20,
    webSearchEnabled: false,
    webSearchEngine: 'google',
    webSearchApiKey: '',
    sessionId: crypto.randomUUID(),
  }
}

function loadConfig(): AppConfig {
  const base = defaultConfig()
  try {
    const saved = localStorage.getItem('moe-config')
    if (saved) return { ...base, ...JSON.parse(saved) }
  } catch (e) {
    console.warn('[store] failed to load config:', e)
  }
  return base
}

function saveConfig(config: AppConfig) {
  try {
    localStorage.setItem('moe-config', JSON.stringify(config))
  } catch (e) {
    console.warn('[store] failed to save config:', e)
  }
}

export const useStore = create<AppState>((set) => ({
  messages: [],
  config: loadConfig(),
  dark: window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false,
  streaming: false,
  backendReady: false,

  setConfig: (c) =>
    set((s) => {
      const next = { ...s.config, ...c }
      saveConfig(next)
      return { config: next }
    }),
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
