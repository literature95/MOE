import { useEffect, useRef, useState, useCallback, memo } from 'react'
import { useStore, type Choice, type Message, type ToolStep } from '../store'
import { chatStream, testConnection, fetchSkills, fetchFileTree, fetchFileContent, webFetchContent, fetchProviders, fetchUsage, fetchMessages, fetchSessions, fetchMemoryUsage, searchWorkspace, searchWorkspaceContent } from '../api'

import { loadRoles, addRole, updateRole, deleteRole, getRoleById } from '../roles'
import { Zap, Settings, Folder, Send, Globe, Square } from 'lucide-react'
import FileTree from '../components/FileTree'
import FileEditor from '../components/FileEditor'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'

export default function ChatPage() {
  const store = useStore()
  const { config, setConfig, messages, addMessage, setMessages, appendToken, updateLastMessage, appendToolStep, updateLastToolStep, finalizeRunningTools, streaming, setStreaming, resetMessages } = store

  const [leftOpen, setLeftOpen] = useState(false)
  const [rightOpen, setRightOpen] = useState(false)
  const [skills, setSkills] = useState<any[]>([])
  const [inputText, setInputText] = useState('')
  const [showModelPicker, setShowModelPicker] = useState(false)
  const msgEndRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const abortRef = useRef<AbortController | null>(null)
  const stoppedByUserRef = useRef(false)

  const [openFile, setOpenFile] = useState<{ path: string; content: string } | null>(null)
  const [editorCollapsed, setEditorCollapsed] = useState(false)
  const [selectedFiles, setSelectedFiles] = useState<Set<string>>(new Set())
  const [webviewActive, setWebviewActive] = useState(false)

  useEffect(() => { msgEndRef.current?.scrollIntoView({ behavior: 'smooth' }) }, [messages])
  useEffect(() => { if (!streaming) inputRef.current?.focus() }, [streaming])

  useEffect(() => {
    fetchSkills().then(setSkills)
  }, [])

  // 加载历史消息
  useEffect(() => {
    if (config.memoryMode !== 'off' && config.sessionId) {
      fetchMessages(config.sessionId).then(msgs => {
        setMessages(msgs)
      })
    }
  }, [config.sessionId, config.memoryMode])

  const pickWorkspace = useCallback(async () => {
    if ((window as any).electronAPI) {
      const dir = await (window as any).electronAPI.openDir()
      if (dir) setConfig({ workspace: dir })
    } else {
      const inp = document.createElement('input')
      inp.type = 'file'; inp.webkitdirectory = true
      inp.onchange = () => {
        if (inp.files && inp.files.length > 0) {
          const first = inp.files[0]
          const fp = (first as any).path || ''
          const fullPath = fp
            ? fp.substring(0, fp.length - first.name.length).replace(/[/\\]$/, '')
            : first.webkitRelativePath.split('/')[0]
          setConfig({ workspace: fullPath, workspaceFiles: Array.from(inp.files).map(f => f.webkitRelativePath || f.name) })
        }
      }
      inp.click()
    }
  }, [setConfig])

  const workspaceShortName = config.workspace
    ? config.workspace.split(/[/\\]/).filter(Boolean).pop() || config.workspace
    : ''

  const appendToInput = useCallback((text: string) => {
    setInputText(prev => (prev ? prev + '\n\n' : '') + text)
  }, [])

  const sendMessage = async (text: string) => {
    if (!text.trim() || streaming) return
    addMessage({ role: 'user', content: text })
    addMessage({ role: 'assistant', content: '' })
    setStreaming(true)
    stoppedByUserRef.current = false
    const controller = new AbortController()
    abortRef.current = controller
    const timeout = setTimeout(() => { controller.abort() }, 60000)
    try {
      const stream = chatStream({
        message: text, session_id: config.sessionId,
        config: {
          provider: config.provider, base_url: config.baseUrl, api_key: config.apiKey,
          model: config.model, temperature: config.temperature, workspace: config.workspace,
          active_skills: config.activeSkills, system_prompt: config.systemPrompt,
          memory_mode: config.memoryMode, memory_turns: config.memoryTurns,
          web_search_enabled: config.webSearchEnabled,
        },
      }, controller.signal)
      let fullContent = ''
      let choices: Choice[] | undefined
      for await (const event of stream) {
        if (event.type === 'token') { fullContent += event.content; appendToken(event.content) }
        else if (event.type === 'choices') choices = event.choices
        else if (event.type === 'tool_start') appendToolStep({ name: event.name, args: event.args, status: 'running' })
        else if (event.type === 'tool_end') updateLastToolStep({ result: event.result, ok: event.ok, status: 'done' })
        else if (event.type === 'error') throw new Error(event.message)
      }
      const stripped = fullContent.replace(/```choices\n[\s\S]*?\n```\n?/g, '').trim()
      updateLastMessage(stripped, choices)
    } catch (e: any) {
      finalizeRunningTools()
      if (e?.name === 'AbortError' || /abort/i.test(e?.message || '')) {
        if (stoppedByUserRef.current) {
          const partial = useStore.getState().messages.at(-1)?.content || ''
          updateLastMessage(partial + (partial ? '\n\n' : '') + '_(已停止)_')
        } else {
          updateLastMessage('错误: 请求超时，请检查模型配置是否正确')
        }
      } else {
        updateLastMessage(`错误: ${e.message || e}`)
      }
    } finally { clearTimeout(timeout); abortRef.current = null; setStreaming(false) }
  }

  const handleStop = () => {
    stoppedByUserRef.current = true
    abortRef.current?.abort()
  }

  const sendMessageRef = useRef(sendMessage)
  sendMessageRef.current = sendMessage
  const handleChoiceSelect = useCallback((id: string) => {
    sendMessageRef.current(`我选择 ${id}`)
  }, [])

  const handleSend = () => {
    if (inputText.trim()) { sendMessage(inputText.trim()); setInputText('') }
  }

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); handleSend() }
  }

  const hasMessages = messages.length > 0
  const activeRole = config.roleId ? getRoleById(config.roleId) : null

  const handleFileSelect = async (path: string) => {
    if (!config.workspace) return
    const content = await fetchFileContent(config.workspace, path)
    setOpenFile({ path, content })
  }

  const newSession = () => {
    setConfig({ sessionId: crypto.randomUUID() })
    resetMessages()
  }

  const handleSelectedToContext = () => {
    if (!config.workspace || selectedFiles.size === 0) return
    const refs = Array.from(selectedFiles).map(f => `@file:${f}`).join(' ')
    appendToInput(refs)
    setSelectedFiles(new Set())
  }

  const handleEditorSelect = (text: string, filePath: string) => {
    appendToInput(`@file:${filePath}`)
  }

  return (
    <div className="h-full flex flex-col">
      <div className="shrink-0 flex items-center justify-between px-4 py-2">
        <div className="flex items-center gap-1">
          <button onClick={() => setLeftOpen(true)}
            className="p-2 rounded-xl transition-all hover:opacity-70"
            style={{ background: 'var(--bg-secondary)', color: 'var(--text-tertiary)' }}>
            <Zap size={18} />
          </button>
          <button onClick={newSession}
            className="px-3 py-1.5 rounded-xl text-xs transition-all hover:opacity-70"
            style={{ background: 'var(--bg-secondary)', color: 'var(--text-tertiary)' }}>
            + 新对话
          </button>
        </div>
        <button onClick={() => setRightOpen(true)}
          className="p-2 rounded-xl transition-all hover:opacity-70"
          style={{ background: 'var(--bg-secondary)', color: 'var(--text-tertiary)' }}>
          <Settings size={18} />
        </button>
      </div>

      <div className="flex-1 flex flex-col overflow-hidden">
        {!hasMessages && !openFile ? (
          <div className="flex-1 flex items-center justify-center px-4">
            <div className="w-full max-w-2xl mx-auto text-center space-y-6">
              <p className="text-lg" style={{ color: 'var(--text-tertiary)' }}>今天有什么想做的？</p>
              <InputArea
                inputText={inputText} setInputText={setInputText}
                handleSend={handleSend} handleKeyDown={handleKeyDown}
                streaming={streaming} inputRef={inputRef}
                config={config} setConfig={setConfig}
                showModelPicker={showModelPicker} setShowModelPicker={setShowModelPicker}
                pickWorkspace={pickWorkspace} workspaceShortName={workspaceShortName}
                activeRole={activeRole}
                onOpenSettings={() => setRightOpen(true)}
                onStop={handleStop}
              />
            </div>
          </div>
        ) : (
          <div className="flex-1 flex overflow-hidden">
            <div className="flex-1 flex flex-col overflow-hidden">
              <div className="flex-1 overflow-y-auto px-4">
                <div className="w-full max-w-2xl mx-auto py-4 space-y-4">
                  {messages.map((msg, i) => (
                    <MessageBubble key={i} msg={msg} onChoiceSelect={handleChoiceSelect} />
                  ))}
                  {streaming && (
                    <div className="flex gap-1.5 ml-10">
                      <div className="w-1.5 h-1.5 rounded-full bg-[var(--accent)] animate-bounce" style={{ animationDelay: '0ms' }} />
                      <div className="w-1.5 h-1.5 rounded-full bg-[var(--accent)] animate-bounce" style={{ animationDelay: '150ms' }} />
                      <div className="w-1.5 h-1.5 rounded-full bg-[var(--accent)] animate-bounce" style={{ animationDelay: '300ms' }} />
                    </div>
                  )}
                  <div ref={msgEndRef} />
                </div>
              </div>

              <div className="shrink-0 pb-4 pt-2 px-4">
                <div className="max-w-2xl mx-auto">
                  <InputArea
                    inputText={inputText} setInputText={setInputText}
                    handleSend={handleSend} handleKeyDown={handleKeyDown}
                    streaming={streaming} inputRef={inputRef}
                    config={config} setConfig={setConfig}
                    showModelPicker={showModelPicker} setShowModelPicker={setShowModelPicker}
                    pickWorkspace={pickWorkspace} workspaceShortName={workspaceShortName}
                    activeRole={activeRole}
                    onOpenSettings={() => setRightOpen(true)}
                    onStop={handleStop}
                  />
                </div>
              </div>
            </div>

            {openFile && (
              <div className="shrink-0 border-l transition-all" style={{ width: editorCollapsed ? '40px' : '400px' }}>
                <FileEditor
                  wsPath={config.workspace || ''}
                  filePath={openFile.path}
                  content={openFile.content}
                  collapsed={editorCollapsed}
                  onToggleCollapse={() => setEditorCollapsed(v => !v)}
                  onClose={() => { setOpenFile(null); setEditorCollapsed(false) }}
                  onSelect={handleEditorSelect}
                />
              </div>
            )}
          </div>
        )}
      </div>

      {leftOpen && (
        <EnvironmentPanel
          config={config} setConfig={setConfig}
          selectedFiles={selectedFiles} setSelectedFiles={setSelectedFiles}
          onFileSelect={handleFileSelect}
          onSelectedToContext={handleSelectedToContext}
          webviewActive={webviewActive} setWebviewActive={setWebviewActive}
          onClose={() => setLeftOpen(false)}
          appendToInput={appendToInput} />
      )}
      {rightOpen && (
        <SettingsPanel config={config} setConfig={setConfig}
          skills={skills} setSkills={setSkills}
          onClose={() => setRightOpen(false)} />
      )}
    </div>
  )
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)}K`
  return `${(bytes / 1048576).toFixed(1)}M`
}

function MemoryRing({ sessionId }: { sessionId: string }) {
  const [usage, setUsage] = useState({ percent: 0, used_bytes: 0, capacity_bytes: 1048576 })
  const [hover, setHover] = useState(false)

  useEffect(() => {
    if (!sessionId) return
    fetchMemoryUsage(sessionId).then(setUsage).catch((e) => console.warn('[memory] fetch usage failed:', e))
  }, [sessionId])

  const pct = usage.percent
  const r = 10
  const circ = 2 * Math.PI * r
  const offset = circ - Math.min(pct, 100) / 100 * circ
  const color = pct >= 90 ? 'var(--danger)' : pct >= 70 ? '#f59e0b' : 'var(--accent)'
  const label = pct >= 100 ? '满' : `${Math.round(pct)}%`
  const used = formatBytes(usage.used_bytes)
  const cap = formatBytes(usage.capacity_bytes)

  return (
    <div className="shrink-0 relative flex items-center justify-center"
      style={{ width: 28, height: 28 }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}>
      <svg width="28" height="28" viewBox="0 0 28 28">
        <circle cx="14" cy="14" r={r} fill="none" stroke="var(--bg-tertiary)" strokeWidth="3" />
        <circle cx="14" cy="14" r={r} fill="none" stroke={color} strokeWidth="3"
          strokeDasharray={circ} strokeDashoffset={offset}
          transform="rotate(-90 14 14)" style={{ transition: 'stroke-dashoffset 0.4s' }} />
      </svg>
      <span className="absolute text-[9px] font-medium" style={{ color: 'var(--text-secondary)' }}>{label}</span>

      {hover && (
        <div
          className="absolute bottom-full left-1/2 -translate-x-1/2 mb-2 px-3 py-2 rounded-lg shadow-lg text-xs whitespace-nowrap pointer-events-none"
          style={{
            background: 'var(--card-bg)',
            border: '1px solid var(--border)',
            color: 'var(--text)',
            zIndex: 50,
          }}>
          <div className="font-medium mb-1" style={{ color: 'var(--text)' }}>
            记忆用量
          </div>
          <div style={{ color: 'var(--text-tertiary)' }}>
            {pct.toFixed(1)}% · {used} / {cap}
          </div>
          <div style={{ color: 'var(--text-tertiary)' }}>
            上下文已使用
          </div>
          <div className="absolute top-full left-1/2 -translate-x-1/2"
            style={{
              width: 0, height: 0,
              borderLeft: '5px solid transparent',
              borderRight: '5px solid transparent',
              borderTop: '5px solid var(--border)',
            }} />
        </div>
      )}
    </div>
  )
}

function InputArea({ inputText, setInputText, handleSend, handleKeyDown, streaming, inputRef, config, setConfig, showModelPicker, setShowModelPicker, pickWorkspace, workspaceShortName, activeRole, onOpenSettings, onStop }: any) {
  const modelPickerRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!showModelPicker) return
    const handleClickOutside = (e: MouseEvent) => {
      if (modelPickerRef.current && !modelPickerRef.current.contains(e.target as Node)) {
        setShowModelPicker(false)
      }
    }
    document.addEventListener('mousedown', handleClickOutside)
    return () => document.removeEventListener('mousedown', handleClickOutside)
  }, [showModelPicker, setShowModelPicker])

  return (
    <div>
      {/* 主容器 */}
      <div className="rounded-2xl shadow-sm transition-all overflow-hidden"
        style={{ background: 'var(--card-bg)' }}>
        {/* 输入框区域和工具栏 - 有边框 */}
        <div className="rounded-2xl border"
          style={{ borderColor: 'var(--border)' }}>
          {/* 输入框区域 */}
          <div className="px-4 pt-3 pb-1">
            <textarea ref={inputRef} value={inputText} onChange={e => setInputText(e.target.value)}
              onKeyDown={handleKeyDown} rows={2}
              placeholder="今天帮你做些什么？ @ 引用对话文件，/ 调用技能与指令"
              className="w-full text-sm bg-transparent resize-none text-left leading-relaxed focus:outline-none focus:ring-0 focus:border-transparent"
              style={{ color: 'var(--text)', minHeight: '60px', outline: 'none', boxShadow: 'none', border: 'none' }}
            />
          </div>

          {/* 工具栏 */}
          <div className="flex items-center justify-between px-3 py-2">
            {/* 添加按钮 */}
            <button onClick={() => {}}
              className="shrink-0 w-8 h-8 rounded-xl transition-all hover:opacity-70 flex items-center justify-center"
              style={{ background: 'var(--bg-secondary)', color: 'var(--text-tertiary)' }}>
              <span className="text-lg font-medium">+</span>
            </button>

            <div className="flex items-center gap-2">
              {/* 搜索按钮 */}
              <button onClick={() => {}}
                className="shrink-0 w-8 h-8 rounded-xl transition-all hover:opacity-70 flex items-center justify-center"
                style={{ background: 'var(--bg-secondary)', color: 'var(--text-tertiary)' }}>
                <Globe size={16} />
              </button>

              {/* 记忆环 */}
              {config.memoryMode !== 'off' && (
                <MemoryRing sessionId={config.sessionId} />
              )}

              {/* 发送 / 停止按钮 */}
              {streaming ? (
                <button onClick={onStop}
                  className="shrink-0 w-8 h-8 rounded-xl transition-all hover:opacity-80 flex items-center justify-center"
                  style={{ background: 'var(--accent)', color: '#fff' }}
                  title="停止生成">
                  <Square size={14} fill="#fff" />
                </button>
              ) : (
                <button onClick={handleSend} disabled={!inputText.trim()}
                  className="shrink-0 w-8 h-8 rounded-xl transition-all disabled:opacity-30 flex items-center justify-center"
                  style={{ background: 'var(--accent)', color: '#fff' }}>
                  <Send size={16} />
                </button>
              )}
            </div>
          </div>

        </div>

      </div>

      {/* 底部工具栏 - 在主容器外 */}
      <div className="flex items-center justify-between px-3 py-2 mt-2">
        <div className="flex items-center gap-2">
          <button onClick={pickWorkspace}
            className="shrink-0 px-3 py-1.5 rounded-lg text-xs transition-all hover:opacity-70 flex items-center gap-1.5"
            style={{ background: 'var(--bg-secondary)', color: 'var(--text-tertiary)' }}>
            <Folder size={14} />
            <span>选择工作空间</span>
          </button>
          <button onClick={() => {}}
            className="shrink-0 px-3 py-1.5 rounded-lg text-xs transition-all hover:opacity-70 flex items-center gap-1.5"
            style={{ background: 'var(--bg-secondary)', color: 'var(--text-tertiary)' }}>
            <span>🔒</span>
            <span>默认权限</span>
          </button>
        </div>

        {/* 模型选择 - 靠右 */}
        <div ref={modelPickerRef} className="relative shrink-0">
          <button onClick={() => setShowModelPicker(!showModelPicker)}
            className="px-2.5 py-1.5 rounded-xl text-xs font-medium transition-all flex items-center gap-1"
            style={{ background: 'var(--bg-secondary)', color: 'var(--text)' }}>
            <span className="max-w-[80px] truncate">{config.model}</span>
            <span style={{ color: 'var(--text-tertiary)', fontSize: '8px' }}>▼</span>
          </button>
          {showModelPicker && (
            <div className="absolute bottom-full right-0 mb-2 w-64 rounded-2xl border shadow-xl overflow-hidden max-h-80 overflow-y-auto"
              style={{ background: 'var(--card-bg)', borderColor: 'var(--border)', zIndex: 50 }}
              onClick={e => e.stopPropagation()}>
              <div className="px-3 py-2 border-b" style={{ borderColor: 'var(--border)' }}>
                <span className="text-xs font-medium" style={{ color: 'var(--text-tertiary)' }}>选择模型</span>
              </div>
              {config.models.map((m: any) => {
                const isActive = config.model === m.model && config.provider === m.provider
                const categoryLabel = ({
                  official: '官方', cn_official: '国内', aggregator: '聚合', third_party: '第三方', local: '本地'
                } as Record<string, string>)[m.category] || ''
                return (
                  <button key={m.id} onClick={() => {
                    setConfig({ provider: m.provider, baseUrl: m.baseUrl, apiKey: m.apiKey, model: m.model })
                    setShowModelPicker(false)
                  }}
                    className={`w-full text-left px-3 py-2.5 text-xs flex items-center gap-2 transition-colors ${
                      isActive ? '' : 'hover:bg-opacity-50'
                    }`}
                    style={{
                      background: isActive ? 'var(--accent)' : 'transparent',
                      color: isActive ? '#fff' : 'var(--text)',
                    }}>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="font-medium truncate">{m.model}</span>
                        {categoryLabel && (
                          <span className="text-[10px] px-1.5 py-0.5 rounded" 
                            style={{ 
                              background: isActive ? 'rgba(255,255,255,0.2)' : 'var(--bg-secondary)',
                              color: isActive ? '#fff' : 'var(--text-tertiary)'
                            }}>
                            {categoryLabel}
                          </span>
                        )}
                      </div>
                      <div className={`text-[10px] mt-0.5 truncate ${isActive ? 'opacity-80' : 'opacity-60'}`}>
                        {m.label || m.provider}
                      </div>
                    </div>
                    {isActive && (
                      <span className="shrink-0 text-sm">✓</span>
                    )}
                  </button>
                )
              })}
              <div className="border-t" style={{ borderColor: 'var(--border)' }}>
                <button onClick={() => {
                  setShowModelPicker(false)
                  onOpenSettings?.()
                }}
                  className="w-full text-left px-3 py-2.5 text-xs flex items-center gap-2 transition-colors hover:bg-opacity-50"
                  style={{ color: 'var(--text-tertiary)' }}>
                  <span>⚙️</span>
                  <span>配置自定义模型</span>
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

function filterTree(tree: any[], query: string): any[] {
  if (!query.trim()) return tree
  const q = query.toLowerCase()
  const result: any[] = []
  for (const node of tree) {
    const nameMatch = node.name.toLowerCase().includes(q)
    let filteredChildren: any[] | undefined
    if (node.type === 'dir' && node.children) {
      filteredChildren = filterTree(node.children, query)
    }
    if (nameMatch || (filteredChildren && filteredChildren.length > 0)) {
      result.push({ ...node, ...(filteredChildren ? { children: filteredChildren } : {}) })
    }
  }
  return result
}

function WebPreview({ url }: { url: string }) {
  const [blocked, setBlocked] = useState(false)
  const [loaded, setLoaded] = useState(false)

  useEffect(() => {
    // 每次 url 变化重置状态，并启动超时探测：
    // 被 X-Frame-Options / CSP 拦截的站点通常不会触发 onLoad，用超时判定为“无法预览”
    setBlocked(false)
    setLoaded(false)
    const timer = window.setTimeout(() => {
      setLoaded((done) => {
        if (!done) setBlocked(true)
        return done
      })
    }, 4000)
    return () => window.clearTimeout(timer)
  }, [url])

  const openExternal = () => {
    const ea = (window as any).electronAPI
    if (ea?.openExternal) ea.openExternal(url)
    else window.open(url, '_blank', 'noopener,noreferrer')
  }

  if (blocked) {
    return (
      <div className="h-full flex flex-col items-center justify-center gap-2 px-3 text-center">
        <div className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
          该网站禁止在预览窗口中嵌入
        </div>
        <button onClick={openExternal}
          className="px-3 py-1.5 rounded-lg text-[11px] text-white"
          style={{ background: 'var(--accent)' }}>
          在新标签打开
        </button>
      </div>
    )
  }

  return (
    <iframe
      src={url}
      title="workspace-web-preview"
      className="w-full h-full border-0"
      referrerPolicy="no-referrer"
      onLoad={() => setLoaded(true)}
      onError={() => setBlocked(true)}
    />
  )
}

function EnvironmentPanel({ config, setConfig, selectedFiles, setSelectedFiles, onFileSelect, onSelectedToContext, webviewActive, setWebviewActive, onClose, appendToInput }: any) {
  const [tree, setTree] = useState<any[]>([])
  const [treeLoading, setTreeLoading] = useState(false)
  const [fileSearch, setFileSearch] = useState('')
  const [searchMode, setSearchMode] = useState<'path' | 'content'>('path')
  const [searchResults, setSearchResults] = useState<any[]>([])
  const [searchLoading, setSearchLoading] = useState(false)
  const [recentFiles, setRecentFiles] = useState<string[]>([])
  const [webUrlInput, setWebUrlInput] = useState('')
  const [webHistory, setWebHistory] = useState<string[]>([])
  const [webResult, setWebResult] = useState<{ title: string; content: string } | null>(null)
  const [webError, setWebError] = useState('')
  const [webLoading, setWebLoading] = useState(false)
  const [webPageState, setWebPageState] = useState<{ title: string; url: string; canGoBack: boolean; canGoForward: boolean } | null>(null)
  const [workspaceTab, setWorkspaceTab] = useState<'folder' | 'web'>(
    (config.workspace?.startsWith('http://') || config.workspace?.startsWith('https://')) ? 'web' : 'folder'
  )
  const panelRef = useRef<HTMLDivElement>(null)
  const cleanupRef = useRef<(() => void) | null>(null)
  const webviewOpenedRef = useRef(false)

  const isWeb = config.workspace?.startsWith('http://') || config.workspace?.startsWith('https://')

  const loadTree = async () => {
    if (!config.workspace || isWeb) return
    setTreeLoading(true)
    const t = await fetchFileTree(config.workspace)
    setTree(t)
    setTreeLoading(false)
  }

  useEffect(() => {
    if (!isWeb && config.workspace && tree.length === 0) loadTree()
  }, [config.workspace])

  useEffect(() => {
    try {
      const saved = localStorage.getItem('moe-recent-files')
      if (saved) setRecentFiles(JSON.parse(saved))
    } catch {
      setRecentFiles([])
    }
    try {
      const savedHistory = localStorage.getItem('moe-web-history')
      if (savedHistory) setWebHistory(JSON.parse(savedHistory))
    } catch {
      setWebHistory([])
    }
  }, [])

  useEffect(() => {
    if (!webviewActive) return
    const ea = (window as any).electronAPI
    if (!ea?.webview?.onParentResize) return
    const recalc = () => {
      const rect = panelRef.current?.getBoundingClientRect()
      if (!rect) return
      ea.webview.resize({
        x: rect.width, y: 0,
        width: window.innerWidth - rect.width,
        height: window.innerHeight - 60,
      })
    }
    const cleanup = ea.webview.onParentResize(recalc)
    return cleanup
  }, [webviewActive])

  useEffect(() => {
    if (!webviewActive) return
    const ea = (window as any).electronAPI
    if (!ea?.webview?.onNavigated) return
    const cleanup = ea.webview.onNavigated((data: any) => {
      setWebPageState({
        title: data?.title || '加载中...',
        url: data?.url || '',
        canGoBack: !!data?.canGoBack,
        canGoForward: !!data?.canGoForward,
      })
      setWebLoading(false)
    })
    return cleanup
  }, [webviewActive])

  const toggleSelect = (path: string) => {
    setSelectedFiles((prev: Set<string>) => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  const normalizeWebUrl = (value: string) => {
    const trimmed = value.trim()
    if (!trimmed) return ''
    if (/^https?:\/\//i.test(trimmed) || /^mailto:/i.test(trimmed)) return trimmed
    return `https://${trimmed}`
  }

  const saveWebHistory = (url: string) => {
    if (!url) return
    setWebHistory((prev) => {
      const next = [url, ...prev.filter((item) => item !== url)].slice(0, 8)
      try {
        localStorage.setItem('moe-web-history', JSON.stringify(next))
      } catch {
        // ignore
      }
      return next
    })
  }

  function openWebPage(url: string) {
    const normalized = normalizeWebUrl(url)
    if (!normalized) return
    setWebUrlInput(normalized)
    setWebError('')
    setWebResult(null)
    setWebLoading(true)
    setWebPageState({ title: '加载中...', url: normalized, canGoBack: false, canGoForward: false })
    saveWebHistory(normalized)
    // 仅在 URL 真正变化时更新 config，避免 setConfig → effect → openWebPage 循环
    if (config.workspace !== normalized || config.webWorkspace !== normalized) {
      setConfig({ workspace: normalized, webWorkspace: normalized })
    }
    webFetchContent(normalized).then(res => {
      if (res.error) setWebError(res.error)
      else setWebResult({ title: res.title, content: res.content })
    }).catch((e: any) => {
      setWebError(e.message || '请求失败')
    }).finally(() => setWebLoading(false))
  }

  function closeWebview() {
    const ea = (window as any).electronAPI
    if (ea?.webview) ea.webview.close()
    if (cleanupRef.current) { cleanupRef.current(); cleanupRef.current = null }
    setWebviewActive(false)
    webviewOpenedRef.current = false
  }

  useEffect(() => {
    if (isWeb && config.workspace && !webviewOpenedRef.current) {
      webviewOpenedRef.current = true
      openWebPage(config.workspace)
    }
  }, [config.workspace])

  const saveRecentFiles = (items: string[]) => {
    try {
      localStorage.setItem('moe-recent-files', JSON.stringify(items))
    } catch {
      // ignore
    }
  }

  const addRecentFile = (filePath: string) => {
    if (!filePath) return
    setRecentFiles((prev) => {
      const next = [filePath, ...prev.filter((p) => p !== filePath)].slice(0, 8)
      saveRecentFiles(next)
      return next
    })
  }

  const handleOpenFile = (filePath: string) => {
    addRecentFile(filePath)
    onFileSelect(filePath)
  }

  const handleSearch = async (value: string) => {
    setFileSearch(value)
    if (!config.workspace || !value.trim()) {
      setSearchResults([])
      return
    }
    setSearchLoading(true)
    try {
      const results = searchMode === 'path'
        ? await searchWorkspace(config.workspace, value, 50)
        : await searchWorkspaceContent(config.workspace, value, 50)
      setSearchResults(results)
    } catch (e) {
      console.warn('[search] failed', e)
      setSearchResults([])
    } finally {
      setSearchLoading(false)
    }
  }

  const pickFolder = async () => {
    if ((window as any).electronAPI) {
      const dir = await (window as any).electronAPI.openDir()
      if (dir) {
        closeWebview()
        setConfig({ workspace: dir, folderWorkspace: dir })
      }
    } else {
      const inp = document.createElement('input')
      inp.type = 'file'; inp.webkitdirectory = true
      inp.onchange = () => {
        if (inp.files && inp.files.length > 0) {
          const first = inp.files[0]
          const fp = (first as any).path || ''
          const fullPath = fp
            ? fp.substring(0, fp.length - first.name.length).replace(/[/\\]$/, '')
            : first.webkitRelativePath.split('/')[0]
          closeWebview()
          setConfig({ workspace: fullPath, folderWorkspace: fullPath, workspaceFiles: Array.from(inp.files).map(f => f.webkitRelativePath || f.name) })
        }
      }
      inp.click()
    }
  }

  const setWebWorkspace = () => {
    if (webUrlInput.trim()) {
      closeWebview()
      openWebPage(webUrlInput)
    }
  }

  // 切换 tab：不清空另一边状态，仅把生效工作区同步为该 tab 记忆的值
  const switchTab = (tab: 'folder' | 'web') => {
    if (tab === workspaceTab) return
    setWorkspaceTab(tab)
    if (tab === 'folder') {
      // 离开网页 tab 时关闭 webview，避免遮挡；生效工作区切回文件夹
      closeWebview()
      if (config.folderWorkspace) {
        setConfig({ workspace: config.folderWorkspace })
      } else if (isWeb) {
        // 文件夹尚未选择：清掉当前网页的生效工作区，露出选择入口
        setConfig({ workspace: '' })
      }
    } else {
      // 切到网页 tab：若有记忆的网址则重新打开
      if (config.webWorkspace) {
        webviewOpenedRef.current = true
        openWebPage(config.webWorkspace)
      } else if (!isWeb) {
        setConfig({ workspace: '' })
      }
    }
  }

  return (
    <div className="fixed inset-0 z-50" onClick={(e) => { if (e.target === e.currentTarget) { closeWebview(); onClose() } }}>
      <div className="absolute inset-0 bg-black/20 backdrop-blur-sm" />
      <div className="absolute left-0 top-0 bottom-0 w-72 border-r shadow-xl transition-theme overflow-y-auto"
        style={{ background: 'var(--bg)', borderColor: 'var(--border)', animation: 'slideInLeft 0.2s ease-out' }}
        onClick={e => e.stopPropagation()} ref={panelRef}>
        <div className="p-4 space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="font-semibold text-sm">环境</h2>
            <button onClick={() => { closeWebview(); onClose() }} className="p-1 rounded hover:opacity-60" style={{ color: 'var(--text-tertiary)' }}>✕</button>
          </div>

          {/* 顶部常驻 tab：随时切换文件夹 / 网页工作空间，切换不清空另一边状态 */}
          <div className="flex gap-1">
            <button onClick={() => switchTab('folder')}
              className={`flex-1 py-1.5 rounded-lg text-xs transition-all ${workspaceTab === 'folder' ? 'text-white' : ''}`}
              style={{
                background: workspaceTab === 'folder' ? 'var(--accent)' : 'var(--card-bg)',
                color: workspaceTab === 'folder' ? '#fff' : 'var(--text-tertiary)',
                border: workspaceTab === 'folder' ? 'none' : '1px solid var(--border)',
              }}>
              📁 文件夹
            </button>
            <button onClick={() => switchTab('web')}
              className={`flex-1 py-1.5 rounded-lg text-xs transition-all ${workspaceTab === 'web' ? 'text-white' : ''}`}
              style={{
                background: workspaceTab === 'web' ? 'var(--accent)' : 'var(--card-bg)',
                color: workspaceTab === 'web' ? '#fff' : 'var(--text-tertiary)',
                border: workspaceTab === 'web' ? 'none' : '1px solid var(--border)',
              }}>
              🌐 网页
            </button>
          </div>

          {/* 文件夹 tab 内容 */}
          {workspaceTab === 'folder' && (
            !config.folderWorkspace ? (
              <div className="space-y-2">
                <div className="text-xs font-medium" style={{ color: 'var(--text-tertiary)' }}>选择文件夹工作空间</div>
                <button onClick={pickFolder}
                  className="w-full py-2 rounded-lg text-xs text-white"
                  style={{ background: 'var(--accent)' }}>
                  📁 打开文件夹
                </button>
              </div>
            ) : (
              <div>
                <div className="flex items-center justify-between mb-2">
                  <span className="text-xs truncate flex-1" style={{ color: 'var(--text-secondary)' }}>{config.folderWorkspace}</span>
                  <div className="flex items-center gap-1 shrink-0">
                    <button onClick={() => { setConfig({ workspace: '', folderWorkspace: '' }); setTree([]) }}
                      className="text-xs px-1.5 py-0.5 rounded"
                      style={{ background: 'var(--bg-secondary)', color: 'var(--text-tertiary)' }} title="关闭文件夹工作空间">
                      ✕
                    </button>
                    <button onClick={loadTree} disabled={treeLoading}
                      className="text-xs px-2 py-0.5 rounded"
                      style={{ background: 'var(--bg-secondary)', color: 'var(--text-tertiary)' }}>
                      {treeLoading ? '...' : '刷新'}
                    </button>
                  </div>
                </div>
                <div className="flex gap-1 mb-2">
                  <button onClick={() => setSearchMode('path')} className={`flex-1 py-1 rounded-lg text-[11px] ${searchMode === 'path' ? 'text-white' : ''}`} style={{ background: searchMode === 'path' ? 'var(--accent)' : 'var(--bg-secondary)', color: searchMode === 'path' ? '#fff' : 'var(--text-tertiary)' }}>路径</button>
                  <button onClick={() => setSearchMode('content')} className={`flex-1 py-1 rounded-lg text-[11px] ${searchMode === 'content' ? 'text-white' : ''}`} style={{ background: searchMode === 'content' ? 'var(--accent)' : 'var(--bg-secondary)', color: searchMode === 'content' ? '#fff' : 'var(--text-tertiary)' }}>内容</button>
                </div>
                <div className="mb-2">
                  <input type="text" placeholder={searchMode === 'path' ? '搜索文件或路径...' : '搜索文件内容...'} value={fileSearch}
                    onChange={e => handleSearch(e.target.value)}
                    className="w-full px-2.5 py-1.5 rounded-lg border text-xs"
                    style={{ background: 'var(--bg)', color: 'var(--text)', borderColor: 'var(--border)' }} />
                </div>
                <div className="text-[11px] mb-2" style={{ color: 'var(--text-tertiary)' }}>
                  {searchLoading ? '正在搜索...' : fileSearch.trim() ? `找到 ${searchResults.length} 条结果` : '输入关键词即可搜索文件和路径'}
                </div>
                <div className="max-h-[50vh] overflow-y-auto">
                  {fileSearch.trim() ? (
                    <div className="space-y-1">
                      {searchResults.length === 0 ? (
                        <div className="text-xs" style={{ color: 'var(--text-tertiary)' }}>没有匹配结果</div>
                      ) : searchResults.map((item: any, idx: number) => (
                        <button
                          key={`${item.type}-${item.path}-${idx}`}
                          onClick={() => handleOpenFile(item.path)}
                          className="w-full text-left px-2 py-1.5 rounded-lg border text-xs transition-all hover:opacity-80"
                          style={{ background: 'var(--card-bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
                        >
                          <div className="font-medium truncate">{item.name || item.path}</div>
                          <div className="text-[10px] mt-0.5" style={{ color: 'var(--text-tertiary)' }}>{item.path}</div>
                          {item.line != null && (
                            <div className="text-[10px] mt-1 opacity-70" style={{ color: 'var(--text-secondary)' }}>
                              第 {item.line} 行: {item.content}
                            </div>
                          )}
                        </button>
                      ))}
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {recentFiles.length > 0 && (
                        <div>
                          <div className="text-[11px] font-medium mb-1" style={{ color: 'var(--text-tertiary)' }}>最近打开</div>
                          <div className="space-y-1">
                            {recentFiles.map((filePath) => (
                              <button key={filePath} onClick={() => handleOpenFile(filePath)} className="w-full text-left px-2 py-1.5 rounded-lg border text-xs transition-all hover:opacity-80" style={{ background: 'var(--card-bg)', borderColor: 'var(--border)', color: 'var(--text)' }}>
                                {filePath}
                              </button>
                            ))}
                          </div>
                        </div>
                      )}
                      <FileTree tree={filterTree(tree, fileSearch)} selected={selectedFiles}
                        onSelect={handleOpenFile} onToggleSelect={toggleSelect} wsPath={config.folderWorkspace} />
                    </div>
                  )}
                </div>
                {selectedFiles.size > 0 && (
                  <button onClick={onSelectedToContext}
                    className="w-full mt-2 py-1.5 rounded-lg text-xs text-white"
                    style={{ background: 'var(--accent)' }}>
                    已选 {selectedFiles.size} 个 → 加入上下文
                  </button>
                )}
                <button onClick={() => { setConfig({ workspace: '', folderWorkspace: '' }); setTree([]) }}
                  className="w-full mt-2 py-1 rounded-lg text-xs"
                  style={{ background: 'var(--bg-secondary)', color: 'var(--text-tertiary)' }}>
                  更换文件夹
                </button>
              </div>
            )
          )}

          {/* 网页 tab 内容 */}
          {workspaceTab === 'web' && (
            !config.webWorkspace ? (
              <div className="space-y-2">
                <div className="text-xs font-medium" style={{ color: 'var(--text-tertiary)' }}>选择网页工作空间</div>
                <div className="flex gap-2">
                  <input value={webUrlInput} onChange={e => { setWebUrlInput(e.target.value); setWebError('') }}
                    onKeyDown={e => { if (e.key === 'Enter') setWebWorkspace() }}
                    placeholder="输入网址或域名..."
                    className="flex-1 px-2.5 py-1.5 rounded-lg border text-xs"
                    style={{ background: 'var(--bg)', color: 'var(--text)', borderColor: 'var(--border)' }} />
                  <button onClick={setWebWorkspace}
                    className="px-3 py-1.5 rounded-lg text-xs text-white"
                    style={{ background: 'var(--accent)' }}>
                    打开网页
                  </button>
                </div>
                <div className="flex flex-wrap gap-1">
                  {['https://www.google.com', 'https://developer.mozilla.org', 'https://github.com', 'https://www.bing.com'].map((item) => (
                    <button key={item} onClick={() => { setWebUrlInput(item); setWebWorkspace() }} className="px-2 py-1 rounded-full text-[10px]" style={{ background: 'var(--bg-secondary)', color: 'var(--text-tertiary)' }}>{item.replace('https://', '')}</button>
                  ))}
                </div>
              </div>
            ) : (
              <div className="space-y-3">
                <div className="rounded-lg border p-2 text-[11px] space-y-1" style={{ background: 'var(--card-bg)', borderColor: 'var(--border)' }}>
                  <div className="font-medium truncate">{webPageState?.title || '未加载页面'}</div>
                  <div className="truncate" style={{ color: 'var(--text-tertiary)' }}>{webPageState?.url || config.webWorkspace}</div>
                  <div className="flex gap-2 text-[10px]" style={{ color: 'var(--text-tertiary)' }}>
                    <span>后退 {webPageState?.canGoBack ? '可用' : '不可用'}</span>
                    <span>前进 {webPageState?.canGoForward ? '可用' : '不可用'}</span>
                  </div>
                </div>
                <div className="rounded-lg border overflow-hidden" style={{ background: 'var(--card-bg)', borderColor: 'var(--border)' }}>
                  <div className="px-2 py-1 text-[10px] font-medium" style={{ background: 'var(--bg-secondary)', color: 'var(--text-tertiary)' }}>工作区内预览</div>
                  <div className="h-64">
                    <WebPreview url={config.webWorkspace} />
                  </div>
                </div>
                <div className="flex gap-2">
                  <input value={webUrlInput || config.webWorkspace} onChange={e => { setWebUrlInput(e.target.value); setWebError('') }}
                    onKeyDown={e => { if (e.key === 'Enter') openWebPage(webUrlInput || config.webWorkspace) }}
                    className="flex-1 px-2.5 py-1.5 rounded-lg border text-xs"
                    style={{ background: 'var(--bg)', color: 'var(--text)', borderColor: 'var(--border)' }} />
                  <button onClick={() => openWebPage(webUrlInput || config.webWorkspace)}
                    className="px-2.5 py-1.5 rounded-lg text-xs text-white disabled:opacity-40"
                    style={{ background: 'var(--accent)' }}>
                    {webLoading ? '...' : '前往'}
                  </button>
                </div>
                {webHistory.length > 0 && (
                  <div className="space-y-1">
                    <div className="text-[10px] font-medium" style={{ color: 'var(--text-tertiary)' }}>最近访问</div>
                    <div className="flex flex-wrap gap-1">
                      {webHistory.map((item) => (
                        <button key={item} onClick={() => openWebPage(item)} className="px-2 py-1 rounded-full text-[10px] max-w-full truncate" style={{ background: 'var(--bg-secondary)', color: 'var(--text-tertiary)' }} title={item}>{item}</button>
                      ))}
                    </div>
                  </div>
                )}
                <div className="flex gap-1">
                  <button onClick={() => (window as any).electronAPI?.webview?.goBack()}
                    className="flex-1 py-1.5 rounded-lg text-xs"
                    style={{ background: 'var(--bg-secondary)', color: 'var(--text-secondary)' }}>
                    ← 后退
                  </button>
                  <button onClick={() => (window as any).electronAPI?.webview?.goForward()}
                    className="flex-1 py-1.5 rounded-lg text-xs"
                    style={{ background: 'var(--bg-secondary)', color: 'var(--text-secondary)' }}>
                    前进 →
                  </button>
                  <button onClick={() => (window as any).electronAPI?.webview?.reload()}
                    className="flex-1 py-1.5 rounded-lg text-xs"
                    style={{ background: 'var(--bg-secondary)', color: 'var(--text-secondary)' }}>
                    ↻ 刷新
                  </button>
                  <button onClick={() => { closeWebview(); setConfig({ workspace: '', webWorkspace: '' }); setWebPageState(null); setWebResult(null); webviewOpenedRef.current = false }}
                    className="flex-1 py-1.5 rounded-lg text-xs"
                    style={{ background: 'rgba(239,68,68,0.1)', color: 'var(--danger)' }}>
                    关闭
                  </button>
                </div>
                {webResult && (
                  <div className="p-2 rounded-lg border text-xs space-y-1"
                    style={{ background: 'var(--card-bg)', borderColor: 'var(--border)' }}>
                    <div className="font-medium truncate">{webResult.title || '无标题'}</div>
                    <div className="max-h-40 overflow-y-auto" style={{ color: 'var(--text-secondary)' }}>
                      {webResult.content.slice(0, 2000)}
                    </div>
                    <button onClick={() => appendToInput(webResult.content)}
                      className="text-xs" style={{ color: 'var(--accent)' }}>
                      加入输入栏
                    </button>
                  </div>
                )}
              </div>
            )
          )}
        </div>
      </div>
    </div>
  )
}

function SettingsPanel({ config, setConfig, skills, setSkills, onClose }: any) {
  const [activeTab, setActiveTab] = useState<'model' | 'role' | 'memory' | 'skill'>('model')

  return (
    <div className="fixed inset-0 z-50" onClick={onClose}>
      <div className="absolute inset-0 bg-black/20 backdrop-blur-sm" />
      <div className="absolute right-0 top-0 bottom-0 w-[300px] border-l shadow-xl transition-theme overflow-y-auto"
        style={{ background: 'var(--bg)', borderColor: 'var(--border)', animation: 'slideInRight 0.2s ease-out' }}
        onClick={e => e.stopPropagation()}>
        <div className="p-4 space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="font-semibold text-sm">设置</h2>
            <button onClick={onClose} className="p-1 rounded hover:opacity-60" style={{ color: 'var(--text-tertiary)' }}>✕</button>
          </div>

          <div className="flex gap-1 rounded-xl p-1" style={{ background: 'var(--bg-secondary)' }}>
            {(['model', 'role', 'memory', 'skill'] as const).map(tab => (
              <button key={tab} onClick={() => setActiveTab(tab)}
                className={`flex-1 py-1.5 rounded-lg text-xs font-medium transition-all ${activeTab === tab ? 'text-white shadow-sm' : 'opacity-60'}`}
                style={{
                  background: activeTab === tab ? 'var(--accent)' : 'transparent',
                  color: activeTab === tab ? '#fff' : 'var(--text)',
                }}>
                {{ model: '模型', role: '角色', memory: '记忆', skill: '技能' }[tab]}
              </button>
            ))}
          </div>

          {activeTab === 'model' && <ModelTab config={config} setConfig={setConfig} />}
          {activeTab === 'role' && <RoleTab config={config} setConfig={setConfig} />}
          {activeTab === 'memory' && <MemoryTab config={config} setConfig={setConfig} />}
          {activeTab === 'skill' && <SkillTab config={config} setConfig={setConfig} skills={skills} setSkills={setSkills} />}
        </div>
      </div>
    </div>
  )
}

function ModelTab({ config, setConfig }: any) {
  const [providers, setProviders] = useState<Record<string, any>>({})
  const [usage, setUsage] = useState<Record<string, any>>({})
  const [testResult, setTestResult] = useState<string>('')
  const [testing, setTesting] = useState(false)
  const [selectedProvider, setSelectedProvider] = useState('')
  const [editBaseUrl, setEditBaseUrl] = useState('')
  const [editApiKey, setEditApiKey] = useState('')
  const [editModel, setEditModel] = useState('')
  const [formTestResult, setFormTestResult] = useState<string>('')
  const [formTesting, setFormTesting] = useState(false)
  const [activeCategory, setActiveCategory] = useState<string>('official')

  useEffect(() => {
    fetchProviders().then(setProviders).catch(() => {})
    fetchUsage().then(setUsage).catch(() => {})
  }, [])

  const categoryOrder = ['official', 'cn_official', 'aggregator', 'third_party', 'local']
  const categoryLabels: Record<string, string> = {
    official: '官方 API', cn_official: '国内官方', aggregator: '聚合平台', third_party: '第三方', local: '本地部署',
  }

  const pickProvider = (key: string, info: any) => {
    setSelectedProvider(key)
    setEditBaseUrl(info.base_url || '')
    setEditModel(info.default_model || 'gpt-4o')
    setEditApiKey('')
    setFormTestResult('')
  }

  const testAndAddModel = async () => {
    if (!editModel || !editApiKey || !selectedProvider) return
    setFormTesting(true)
    setFormTestResult('')
    try {
      const res = await testConnection({
        provider: selectedProvider,
        base_url: editBaseUrl,
        api_key: editApiKey,
        model: editModel,
      })
      if (res.error) {
        setFormTestResult(`❌ ${res.error}`)
        setFormTesting(false)
        return
      }
      setFormTestResult(`✅ ok (${res.latency_ms}ms)`)
      const id = `model-${selectedProvider}-${editModel}`
      const entry = {
        id,
        provider: selectedProvider,
        label: providers[selectedProvider]?.name || selectedProvider,
        baseUrl: editBaseUrl,
        apiKey: editApiKey,
        model: editModel,
        capabilities: providers[selectedProvider]?.capabilities || [],
        category: providers[selectedProvider]?.category || '',
      }
      const exists = config.models.find((m: any) => m.id === id)
      const updated = exists
        ? config.models.map((m: any) => m.id === id ? entry : m)
        : [...config.models, entry]
      setConfig({ provider: selectedProvider, baseUrl: editBaseUrl, apiKey: editApiKey, model: editModel, models: updated })
      setFormTesting(false)
      setSelectedProvider(''); setEditBaseUrl(''); setEditApiKey(''); setEditModel(''); setFormTestResult('')
    } catch (e: any) {
      setFormTestResult(`❌ 网络错误: ${e.message || e}`)
      setFormTesting(false)
    }
  }

  const removeModel = (id: string) => {
    const remaining = config.models.filter((m: any) => m.id !== id)
    const patch: any = { models: remaining }
    if (config.models.find((m: any) => m.id === id && m.model === config.model && m.provider === config.provider)) {
      const next = remaining[0]
      if (next) { patch.provider = next.provider; patch.baseUrl = next.baseUrl; patch.apiKey = next.apiKey; patch.model = next.model }
    }
    setConfig(patch)
  }

  const testModel = async () => {
    setTesting(true)
    setTestResult('')
    const res = await testConnection({
      provider: config.provider,
      base_url: config.baseUrl,
      api_key: config.apiKey,
      model: config.model,
    })
    setTestResult(res.error ? `❌ ${res.error}` : `✅ ok (${res.latency_ms}ms)`)
    setTesting(false)
  }

  const modelUsage = usage.by_model?.[config.model] || 0
  const totalTokens = usage.total_tokens || 0
  const totalRequests = usage.total_requests || 0

  return (
    <div className="space-y-3">
      {/* Provider 分组网格 - 标签切换 */}
      <div className="text-xs font-medium mb-1" style={{ color: 'var(--text-tertiary)' }}>选择提供商</div>
      <div className="flex gap-1 mb-2">
        {categoryOrder.map(cat => {
          const list = Object.entries(providers).filter(([, v]: any) => v.category === cat)
          if (list.length === 0) return null
          const isActive = activeCategory === cat
          return (
            <button key={cat} onClick={() => setActiveCategory(cat)}
              className={`flex-1 min-0 px-1 py-1 rounded-lg text-[10px] transition-all truncate ${
                isActive ? 'text-white' : ''
              }`}
              style={{
                background: isActive ? 'var(--accent)' : 'var(--card-bg)',
                color: isActive ? '#fff' : 'var(--text-tertiary)',
                border: isActive ? 'none' : '1px solid var(--border)',
              }}>
              {categoryLabels[cat] || cat}
            </button>
          )
        })}
      </div>
      {(() => {
        const list = Object.entries(providers).filter(([, v]: any) => v.category === activeCategory)
        if (list.length === 0) return null
        return (
          <div className="grid grid-cols-2 gap-1">
            {list.map(([key, info]: [string, any]) => {
              const active = selectedProvider === key
              return (
                <button key={key} onClick={() => pickProvider(key, info)}
                  className={`flex items-center gap-1.5 px-2 py-1.5 rounded-lg text-xs text-left transition-all ${
                    active ? 'text-white' : 'hover:opacity-80'
                  }`}
                  style={{
                    background: active ? 'var(--accent)' : 'var(--card-bg)',
                    border: active ? 'none' : '1px solid var(--border)',
                    color: active ? '#fff' : 'var(--text)',
                  }}>
                  <span>{info.icon || '🤖'}</span>
                  <span className="truncate">{info.name || key}</span>
                  {info.capabilities?.includes('vision') && <span className="ml-auto text-[10px] opacity-70">🖼</span>}
                </button>
              )
            })}
          </div>
        )
      })()}

      {/* 配置表单 */}
      {selectedProvider && (
        <div className="p-3 rounded-xl border space-y-2" style={{ background: 'var(--card-bg)', borderColor: 'var(--border)' }}>
          <div className="text-xs font-medium" style={{ color: 'var(--text-tertiary)' }}>
            {providers[selectedProvider]?.name || selectedProvider}
          </div>
          <input value={editBaseUrl} onChange={e => setEditBaseUrl(e.target.value)}
            placeholder="Base URL" className="w-full px-2.5 py-1.5 rounded-lg border text-xs"
            style={{ background: 'var(--bg)', color: 'var(--text)', borderColor: 'var(--border)' }} />
          <input value={editApiKey} onChange={e => setEditApiKey(e.target.value)}
            type="password" placeholder="API Key" className="w-full px-2.5 py-1.5 rounded-lg border text-xs"
            style={{ background: 'var(--bg)', color: 'var(--text)', borderColor: 'var(--border)' }} />
          <input value={editModel} onChange={e => setEditModel(e.target.value)}
            placeholder="模型名" className="w-full px-2.5 py-1.5 rounded-lg border text-xs"
            style={{ background: 'var(--bg)', color: 'var(--text)', borderColor: 'var(--border)' }} />
          <div className="flex gap-2">
            <button onClick={testAndAddModel} disabled={formTesting || !editApiKey || !editModel}
              className="flex-1 py-1.5 rounded-lg text-xs text-white disabled:opacity-40" style={{ background: 'var(--accent)' }}>
              {formTesting ? '测试中...' : '测试并添加'}
            </button>
            <button onClick={() => { setSelectedProvider(''); setEditApiKey(''); setEditModel(''); setFormTestResult('') }}
              className="py-1.5 px-3 rounded-lg text-xs" style={{ background: 'var(--bg-secondary)', color: 'var(--text-secondary)' }}>取消</button>
          </div>
          {formTestResult && <div className="text-xs mt-1">{formTestResult}</div>}
        </div>
      )}

      {/* 已添加模型列表 */}
      <div className="text-xs font-medium mt-2" style={{ color: 'var(--text-tertiary)' }}>已添加的模型</div>
      {config.models.length === 0 ? (
        <div className="text-xs" style={{ color: 'var(--text-tertiary)' }}>暂无已配置的模型，选择上方提供商后填写 API Key 添加</div>
      ) : (
        <div className="space-y-1">
          {config.models.map((m: any) => {
            const active = config.model === m.model && config.provider === m.provider
            const hasKey = !!m.apiKey
            return (
              <div key={m.id} className={`px-3 py-2 rounded-xl text-sm flex items-center justify-between transition-all ${active ? '' : 'opacity-70'}`}
                style={{ background: active ? 'var(--accent)' : 'var(--card-bg)', color: active ? '#fff' : 'var(--text)', border: active ? 'none' : '1px solid var(--border)' }}>
                <button className="flex-1 text-left" onClick={() => {
                  if (!hasKey) {
                    setSelectedProvider(m.provider)
                    setEditBaseUrl(m.baseUrl)
                    setEditModel(m.model)
                    setEditApiKey('')
                    setFormTestResult('')
                  } else {
                    setConfig({ provider: m.provider, baseUrl: m.baseUrl, apiKey: m.apiKey, model: m.model })
                  }
                }}>
                  <div className="text-xs font-medium truncate">{m.model}</div>
                  <div className="text-[10px] opacity-70">{m.label}</div>
                  {!hasKey && <span className="text-[10px] mt-0.5 inline-block px-1 rounded" style={{ background: 'var(--bg-secondary)', color: 'var(--text-tertiary)' }}>未配置</span>}
                </button>
                <button onClick={() => removeModel(m.id)} className="text-xs opacity-60 hover:opacity-100 ml-2 shrink-0">✕</button>
              </div>
            )
          })}
        </div>
      )}

      {/* 测试按钮 */}
      <div className="flex items-center gap-2">
        <button onClick={testModel} disabled={testing || !config.apiKey}
          className="px-3 py-1.5 rounded-lg text-xs text-white disabled:opacity-40"
          style={{ background: 'var(--accent)' }}>
          {testing ? '测试中...' : '测试连接'}
        </button>
        {testResult && <span className="text-xs">{testResult}</span>}
      </div>

      {/* 用量统计 */}
      <div className="p-2 rounded-lg text-xs space-y-0.5" style={{ background: 'var(--bg-secondary)', color: 'var(--text-tertiary)' }}>
        <div>会话总量: {totalRequests} 次</div>
        <div>总 Token: {totalTokens.toLocaleString()}</div>
        {config.model && <div>当前模型用量: {modelUsage.toLocaleString()} tokens</div>}
      </div>
    </div>
  )
}

function RoleTab({ config, setConfig }: any) {
  const [roles, setRoles] = useState<any[]>([])
  const [editingId, setEditingId] = useState<string | null>(null)
  const [showForm, setShowForm] = useState(false)
  const [formName, setFormName] = useState('')
  const [formAvatar, setFormAvatar] = useState('🤖')
  const [formPrompt, setFormPrompt] = useState('')
  const [formSkills, setFormSkills] = useState<string[]>([])

  const refresh = () => setRoles(loadRoles())

  useEffect(() => { refresh() }, [])

  const switchRole = (r: any) => {
    setConfig({ roleId: r.id, systemPrompt: r.prompt, activeSkills: r.skills || [] })
  }

  const openNew = () => {
    setEditingId(null); setFormName(''); setFormAvatar('🤖'); setFormPrompt(''); setFormSkills([]); setShowForm(true)
  }

  const openEdit = (r: any) => {
    setEditingId(r.id); setFormName(r.name); setFormAvatar(r.avatar); setFormPrompt(r.prompt); setFormSkills(r.skills || []); setShowForm(true)
  }

  const saveRole = () => {
    if (!formName || !formPrompt) return
    if (editingId) {
      updateRole(editingId, { name: formName, avatar: formAvatar, prompt: formPrompt, skills: formSkills })
      if (config.roleId === editingId) {
        setConfig({ systemPrompt: formPrompt, activeSkills: formSkills })
      }
    } else {
      const created = addRole({ name: formName, avatar: formAvatar, prompt: formPrompt, skills: formSkills })
      setConfig({ roleId: created.id, systemPrompt: created.prompt, activeSkills: created.skills })
    }
    setShowForm(false); refresh()
  }

  const removeRole = (id: string) => {
    if (!confirm('删除角色？')) return
    deleteRole(id)
    if (config.roleId === id) {
      setConfig({ roleId: null, systemPrompt: '', activeSkills: [] })
    }
    refresh()
  }

  const [optimizingId, setOptimizingId] = useState<string | null>(null)

  const optimizeRole = async (r: any) => {
    if (!config.provider || !config.apiKey) {
      alert('请先在"模型"页配置好 API Key')
      return
    }
    setOptimizingId(r.id)
    try {
      const sessionId = `optimize-${Date.now()}`
      const prompt = `请优化以下角色提示词，使其更加专业、清晰、有效：\n\n角色名：${r.name}\n当前提示词：\n${r.prompt}\n\n请直接返回优化后的提示词内容，不要添加任何解释。`
      let optimized = ''
      for await (const chunk of chatStream({
        message: prompt,
        session_id: sessionId,
        config: { provider: config.provider, base_url: config.baseUrl, api_key: config.apiKey, model: config.model }
      })) {
        if (chunk.content) optimized += chunk.content
      }
      if (optimized) {
        updateRole(r.id, { ...r, prompt: optimized.trim() })
        if (config.roleId === r.id) {
          setConfig({ systemPrompt: optimized.trim() })
        }
        refresh()
      }
    } catch (e: any) {
      alert('优化失败：' + (e.message || e))
    } finally {
      setOptimizingId(null)
    }
  }

  const activeRoleId = config.roleId

  const emojiList = ['🤖', '💻', '🌐', '🔍', '🎨', '📊', '🧪', '📝', '⚡', '🎯', '🧠', '🚀']

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <span className="text-xs font-medium" style={{ color: 'var(--text-tertiary)' }}>角色列表</span>
        <button onClick={openNew} className="text-xs" style={{ color: 'var(--accent)' }}>+ 新建</button>
      </div>

      {roles.length === 0 && (
        <div className="text-xs" style={{ color: 'var(--text-tertiary)' }}>暂无角色</div>
      )}

      <div className="space-y-1">
        {roles.map((r: any) => {
          const active = activeRoleId === r.id
          return (
            <div key={r.id} className={`px-3 py-2 rounded-xl text-sm flex items-center justify-between transition-all ${active ? '' : 'opacity-70'}`}
              style={{ background: active ? 'var(--accent)' : 'var(--card-bg)', color: active ? '#fff' : 'var(--text)', border: active ? 'none' : '1px solid var(--border)' }}>
              <button className="flex-1 text-left min-w-0" onClick={() => switchRole(r)}>
                <div className="text-xs font-medium truncate">
                  <span className="mr-1">{r.avatar || '🤖'}</span>
                  {r.name}
                  {r.builtIn && <span className="ml-1 text-[10px] opacity-60">内置</span>}
                </div>
                <div className="text-[10px] mt-0.5 opacity-70 line-clamp-2 break-words">{r.prompt}</div>
                {r.skills?.length > 0 && (
                  <div className="flex gap-1 mt-0.5 flex-wrap">
                    {r.skills.map((s: string) => (
                      <span key={s} className="text-[10px] px-1 rounded" style={{ background: active ? 'rgba(255,255,255,0.2)' : 'var(--bg-secondary)' }}>{s}</span>
                    ))}
                  </div>
                )}
              </button>
              <div className="flex gap-1 ml-2 shrink-0">
                {!r.builtIn && (
                  <>
                    <button onClick={() => optimizeRole(r)} disabled={optimizingId === r.id} className="text-[10px] opacity-60 hover:opacity-100 disabled:opacity-100 disabled:animate-spin" title="AI优化">{optimizingId === r.id ? '⏳' : '✨'}</button>
                    <button onClick={() => openEdit(r)} className="text-[10px] opacity-60 hover:opacity-100">✏️</button>
                    <button onClick={() => removeRole(r.id)} className="text-[10px] opacity-60 hover:opacity-100">🗑️</button>
                  </>
                )}
              </div>
            </div>
          )
        })}
      </div>

      {/* 新建/编辑表单 */}
      {showForm && (
        <div className="p-3 rounded-xl border space-y-2" style={{ background: 'var(--card-bg)', borderColor: 'var(--border)' }}>
          <div className="text-xs font-medium" style={{ color: 'var(--text-tertiary)' }}>{editingId ? '编辑角色' : '新建角色'}</div>

          <div className="flex gap-2 items-center">
            <select value={formAvatar} onChange={e => setFormAvatar(e.target.value)}
              className="px-2 py-1 rounded-lg text-sm border" style={{ background: 'var(--bg)', color: 'var(--text)', borderColor: 'var(--border)' }}>
              {emojiList.map(e => <option key={e} value={e}>{e}</option>)}
            </select>
            <input value={formName} onChange={e => setFormName(e.target.value)}
              placeholder="角色名称" className="flex-1 px-2.5 py-1.5 rounded-lg border text-xs"
              style={{ background: 'var(--bg)', color: 'var(--text)', borderColor: 'var(--border)' }} />
          </div>

          <textarea value={formPrompt} onChange={e => setFormPrompt(e.target.value)}
            placeholder="系统提示词..." rows={3}
            className="w-full px-2.5 py-2 rounded-lg border text-xs resize-none"
            style={{ background: 'var(--bg)', color: 'var(--text)', borderColor: 'var(--border)' }} />

          {/* 技能绑定 */}
          {config.activeSkills.length > 0 && (
            <div>
              <div className="text-[10px] font-medium mb-1" style={{ color: 'var(--text-tertiary)' }}>绑定技能</div>
              <div className="flex flex-wrap gap-1">
                {config.activeSkills.map((s: string) => {
                  const checked = formSkills.includes(s)
                  return (
                    <button key={s} onClick={() => setFormSkills(checked ? formSkills.filter(x => x !== s) : [...formSkills, s])}
                      className={`px-2 py-0.5 rounded text-[10px] ${checked ? 'text-white' : ''}`}
                      style={{ background: checked ? 'var(--accent)' : 'var(--bg-secondary)', color: checked ? '#fff' : 'var(--text)' }}>
                      {checked ? '✓ ' : ''}{s}
                    </button>
                  )
                })}
              </div>
            </div>
          )}

          <div className="flex gap-2">
            <button onClick={saveRole} disabled={!formName || !formPrompt}
              className="flex-1 py-1.5 rounded-lg text-xs text-white disabled:opacity-40" style={{ background: 'var(--accent)' }}>
              {editingId ? '保存' : '创建并应用'}
            </button>
            <button onClick={() => setShowForm(false)} className="py-1.5 px-3 rounded-lg text-xs"
              style={{ background: 'var(--bg-secondary)', color: 'var(--text-secondary)' }}>取消</button>
          </div>
        </div>
      )}

      {/* 自定义提示词 */}
      {!showForm && !config.roleId && (
        <div>
          <div className="text-xs font-medium mb-1" style={{ color: 'var(--text-tertiary)' }}>临时提示词</div>
          <textarea value={config.roleId ? '' : config.systemPrompt}
            onChange={e => { setConfig({ roleId: null, systemPrompt: e.target.value }) }}
            placeholder="不绑定角色，直接写临时提示词..." rows={3}
            className="w-full px-2.5 py-2 rounded-xl border text-xs resize-none"
            style={{ background: 'var(--bg)', color: 'var(--text)', borderColor: 'var(--border)' }} />
        </div>
      )}
    </div>
  )
}

function MemoryTab({ config, setConfig }: any) {
  const [sessions, setSessions] = useState<any[]>([])
  const [usage, setUsage] = useState({ percent: 0, used_bytes: 0 })

  useEffect(() => {
    if (config.memoryMode !== 'off') {
      fetchSessions().then(setSessions).catch(() => {})
      fetchMemoryUsage(config.sessionId).then(setUsage).catch(() => {})
    }
  }, [config.memoryMode, config.sessionId])

  const loadSession = async (id: string) => {
    setConfig({ sessionId: id })
    location.reload()
  }

  const capKB = Math.round(1048576 / 1024)

  return (
    <div className="space-y-3">
      <div>
        <div className="text-xs font-medium mb-1.5" style={{ color: 'var(--text-tertiary)' }}>记忆类型</div>
        <div className="flex gap-2">
          {(['off', 'basic', 'summary'] as const).map(mode => (
            <button key={mode} onClick={() => setConfig({ memoryMode: mode })}
              className={`flex-1 py-2 rounded-xl text-xs font-medium transition-all ${config.memoryMode === mode ? 'text-white' : 'opacity-60'}`}
              style={{ background: config.memoryMode === mode ? 'var(--accent)' : 'var(--card-bg)', color: config.memoryMode === mode ? '#fff' : 'var(--text)', border: config.memoryMode === mode ? 'none' : '1px solid var(--border)' }}>
              {{ off: '无', basic: '对话', summary: '总结' }[mode]}
            </button>
          ))}
        </div>
      </div>
      {config.memoryMode !== 'off' && (
        <>
          {usage.used_bytes > 0 && (
            <div className="text-xs p-2 rounded-lg flex items-center gap-2"
              style={{ background: 'var(--bg-secondary)', color: 'var(--text-tertiary)' }}>
              <span>记忆容量:</span>
              <div className="flex-1 h-2 rounded-full" style={{ background: 'var(--bg-tertiary)' }}>
                <div className="h-full rounded-full transition-all"
                  style={{
                    width: `${Math.min(usage.percent, 100)}%`,
                    background: usage.percent >= 90 ? 'var(--danger)' : usage.percent >= 70 ? '#f59e0b' : 'var(--accent)',
                  }} />
              </div>
              <span className="shrink-0">{Math.round(usage.used_bytes / 1024)}KB/{capKB}KB</span>
            </div>
          )}
          {sessions.length > 0 && (
            <div>
              <div className="text-xs font-medium mb-1.5" style={{ color: 'var(--text-tertiary)' }}>历史会话</div>
              <div className="space-y-1 max-h-40 overflow-y-auto">
                {sessions.map((s: any) => {
                  const active = config.sessionId === s.id
                  return (
                    <button key={s.id} onClick={() => loadSession(s.id)}
                      className={`w-full text-left px-2.5 py-1.5 rounded-lg text-xs transition-all ${active ? 'text-white' : 'opacity-70 hover:opacity-100'}`}
                      style={{ background: active ? 'var(--accent)' : 'var(--card-bg)', border: '1px solid var(--border)' }}>
                      <div className="flex items-center justify-between">
                        <span className="truncate">{s.id.slice(0, 12)}...</span>
                        <span className="text-[10px] opacity-60">{s.size ? `${Math.round(s.size / 1024)}KB` : ''}</span>
                      </div>
                      <div className="text-[10px] opacity-60">{s.updated_at}</div>
                    </button>
                  )
                })}
              </div>
            </div>
          )}
        </>
      )}
      <div className="text-xs p-2 rounded-lg" style={{ background: 'var(--bg-secondary)', color: 'var(--text-tertiary)' }}>
        {config.memoryMode === 'off' && '每次对话独立，不保留上下文。'}
        {config.memoryMode === 'basic' && `文件容量 1MB，超出后自动丢弃最早的消息。当前 ${Math.round(usage.used_bytes / 1024)}KB / 1024KB`}
        {config.memoryMode === 'summary' && `文件容量 1MB，超出后自动总结压缩。`}
      </div>
    </div>
  )
}

function SkillTab({ config, setConfig, skills, setSkills }: any) {
  const [query, setQuery] = useState('')

  const visibleSkills = skills.filter((s: any) => {
    const q = query.trim().toLowerCase()
    if (!q) return true
    return [s.name, s.description, ...(s.triggers || []), ...(s.tools || [])].join(' ').toLowerCase().includes(q)
  })

  return (
    <div className="space-y-3">
      <div>
        <div className="flex items-center justify-between mb-2">
          <div className="text-xs font-medium" style={{ color: 'var(--text-tertiary)' }}>可用能力</div>
          <div className="text-[10px]" style={{ color: 'var(--text-tertiary)' }}>{config.activeSkills.length} / {skills.length} 已启用</div>
        </div>
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="搜索技能、触发词、工具..."
          className="w-full px-2.5 py-1.5 rounded-lg border text-xs mb-2"
          style={{ background: 'var(--bg)', color: 'var(--text)', borderColor: 'var(--border)' }}
        />
        {visibleSkills.length === 0 ? (
          <div className="text-xs" style={{ color: 'var(--text-tertiary)' }}>暂无匹配能力</div>
        ) : visibleSkills.map((s: any) => {
          const active = config.activeSkills.includes(s.name)
          return (
            <button key={s.name} onClick={() => { const updated = active ? config.activeSkills.filter((n: string) => n !== s.name) : [...config.activeSkills, s.name]; setConfig({ activeSkills: updated }) }}
              className={`w-full text-left px-3 py-2.5 rounded-xl text-sm mb-1 transition-all ${active ? '' : 'opacity-70 hover:opacity-100'}`}
              style={{ background: active ? 'var(--accent)' : 'var(--card-bg)', color: active ? '#fff' : 'var(--text)', border: active ? 'none' : '1px solid var(--border)' }}>
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span>{active ? '●' : '○'}</span>
                  <span className="font-medium">{s.name}</span>
                </div>
                <span className="text-[10px] px-1.5 py-0.5 rounded-full" style={{ background: active ? 'rgba(255,255,255,0.16)' : 'var(--bg-secondary)' }}>{active ? '已启用' : '可启用'}</span>
              </div>
              <div className="text-xs mt-0.5 ml-5 opacity-80">{s.description}</div>
              {s.tools?.length > 0 && (
                <div className="flex gap-1 mt-1 ml-5 flex-wrap">
                  {s.tools.map((t: string) => (
                    <span key={t} className="text-[10px] px-1 rounded" style={{background: active ? 'rgba(255,255,255,0.14)' : 'var(--bg-secondary)'}}>🔧 {t}</span>
                  ))}
                </div>
              )}
              {s.triggers?.length > 0 && (
                <div className="flex gap-1 mt-0.5 ml-5 flex-wrap">
                  {s.triggers.map((t: string) => (
                    <span key={t} className="text-[10px] px-1 rounded" style={{background: active ? 'rgba(255,255,255,0.14)' : 'var(--bg-secondary)'}}>⚡ {t}</span>
                  ))}
                </div>
              )}
            </button>
          )
        })}
      </div>
    </div>
  )
}

const MessageBubble = memo(function MessageBubble({ msg, onChoiceSelect }: {
  msg: Message
  onChoiceSelect: (id: string) => void
}) {
  const isUser = msg.role === 'user'
  return (
    <div className={`flex gap-3 ${isUser ? 'flex-row-reverse' : ''}`}>
      <div className={`shrink-0 w-7 h-7 rounded-full flex items-center justify-center text-xs font-medium
        ${isUser ? 'bg-[var(--accent)] text-white' : 'bg-[var(--bg-tertiary)]'}`}>
        {isUser ? 'U' : 'A'}
      </div>
      <div className={`max-w-[75%] ${isUser ? 'text-right' : ''}`}>
        <div className={`p-3 rounded-xl text-sm leading-relaxed ${
          isUser ? 'rounded-tr-sm' : 'rounded-tl-sm'
        }`} style={{
          background: isUser ? 'var(--accent)' : 'var(--card-bg)',
          color: isUser ? '#fff' : 'var(--text)',
          border: isUser ? 'none' : '1px solid var(--border)',
        }}>
          {isUser ? (
            <div className="whitespace-pre-wrap break-words">{msg.content || ''}</div>
          ) : (
            <MarkdownContent content={msg.content || ''} />
          )}
        </div>
        {msg.choices && msg.choices.length > 0 && !isUser && (
          <div className="flex flex-wrap gap-2 mt-2">
            {msg.choices.map(c => (
              <button key={c.id} onClick={() => onChoiceSelect(c.id)}
                className="flex-1 min-w-[140px] p-2.5 rounded-xl border text-left transition-all hover:-translate-y-0.5"
                style={{ background: 'var(--card-bg)', borderColor: 'var(--border)' }}>
                <div className="text-lg">{c.icon}</div>
                <div className="text-xs font-semibold mt-1">{c.title}</div>
                <div className="text-xs opacity-60 mt-0.5">{c.time}</div>
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  )
})

function MarkdownContent({ content }: { content: string }) {
  return (
    <div className="markdown-body break-words">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          pre: ({ children }) => (
            <pre className="my-2 p-2.5 rounded-lg overflow-x-auto text-xs font-mono"
              style={{ background: 'var(--bg-secondary)', color: 'var(--text)' }}>{children}</pre>
          ),
          code: ({ children, className, ...props }: any) => {
            const isBlock = typeof children === 'string' && children.includes('\n')
            if (isBlock) return <code className={className} {...props}>{children}</code>
            return (
              <code className="px-1 py-0.5 rounded text-xs font-mono"
                style={{ background: 'var(--bg-secondary)', color: 'var(--text)' }} {...props}>{children}</code>
            )
          },
          a: ({ children, href }: any) => (
            <a href={href} target="_blank" rel="noreferrer" className="underline"
              style={{ color: 'var(--accent)' }}>{children}</a>
          ),
          ul: ({ children }: any) => <ul className="list-disc pl-4 my-1 space-y-0.5">{children}</ul>,
          ol: ({ children }: any) => <ol className="list-decimal pl-4 my-1 space-y-0.5">{children}</ol>,
          p: ({ children }: any) => <p className="my-1 first:mt-0 last:mb-0">{children}</p>,
          h1: ({ children }: any) => <h1 className="text-base font-medium my-2">{children}</h1>,
          h2: ({ children }: any) => <h2 className="text-sm font-medium my-2">{children}</h2>,
          h3: ({ children }: any) => <h3 className="text-sm font-medium my-1.5">{children}</h3>,
          blockquote: ({ children }: any) => (
            <blockquote className="my-1 pl-2 border-l-2" style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}>{children}</blockquote>
          ),
          table: ({ children }: any) => (
            <table className="my-2 w-full text-xs border-collapse">{children}</table>
          ),
          th: ({ children }: any) => (
            <th className="px-2 py-1 border text-left font-medium" style={{ borderColor: 'var(--border)', background: 'var(--bg-secondary)' }}>{children}</th>
          ),
          td: ({ children }: any) => (
            <td className="px-2 py-1 border" style={{ borderColor: 'var(--border)' }}>{children}</td>
          ),
        }}
      >{content}</ReactMarkdown>
    </div>
  )
}
