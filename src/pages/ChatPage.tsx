import { useEffect, useRef, useState, useCallback } from 'react'
import { useStore, type Choice, getActiveModel } from '../store'
import {
  chatStream,
  fetchSkills,
  fetchFileContent,
  fetchMessages,
  respondPermission,
  type Skill,
} from '../api'

import { Zap, Settings, Globe } from 'lucide-react'
import WindowChrome from '../components/WindowChrome'
import FileEditor from '../components/FileEditor'
import { InputArea } from '../components/chat/InputArea'
import { MessageBubble } from '../components/chat/MessageBubble'
import { EnvironmentPanel } from '../components/workspace/EnvironmentPanel'
import { SettingsPanel } from '../components/settings/SettingsPanel'

export default function ChatPage() {
  const store = useStore()
  const {
    config,
    setConfig,
    messages,
    addMessage,
    setMessages,
    appendToken,
    updateLastMessage,
    appendToolStep,
    updateLastToolStep,
    finalizeRunningTools,
    streaming,
    setStreaming,
    resetMessages,
  } = store

  const [leftOpen, setLeftOpen] = useState(false)
  const [rightOpen, setRightOpen] = useState(false)
  const [workOpen, setWorkOpen] = useState(false)
  const [skills, setSkills] = useState<Skill[]>([])
  const [inputText, setInputText] = useState('')
  const [showModelPicker, setShowModelPicker] = useState(false)
  const msgEndRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const abortRef = useRef<AbortController | null>(null)
  const stoppedByUserRef = useRef(false)
  // 懒生成 sessionId 时置 true，让下方 fetchMessages effect 跳过本次，避免返回 [] 清空刚发的消息
  const justGeneratedRef = useRef(false)
  // 记录已加载过历史的 sessionId，做幂等守卫，挡 StrictMode 双触发与无关重渲染
  const lastLoadedSidRef = useRef<string | null>(null)

  const [openFiles, setOpenFiles] = useState<Array<{ path: string; content: string }>>([])
  const [activeFileIndex, setActiveFileIndex] = useState(0)
  const [selectedFiles, setSelectedFiles] = useState<Set<string>>(new Set())
  const [webviewActive, setWebviewActive] = useState(false)
  // §10.4 权限弹窗：permission_request 事件驱动；流式循环被后端 await 阻塞时仍可交互
  const [permission, setPermission] = useState<{
    requestId: string
    name: string
    args?: Record<string, unknown>
    reason: string
  } | null>(null)
  const [rememberChoice, setRememberChoice] = useState(false)

  useEffect(() => {
    msgEndRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [messages])
  useEffect(() => {
    if (!streaming) inputRef.current?.focus()
  }, [streaming])

  useEffect(() => {
    fetchSkills().then(setSkills)
  }, [])

  // 加载历史消息：懒生成 sessionId 时跳过（避免 fetchMessages 返回 [] 清空刚发的消息）；
  // 同 sessionId 幂等，挡 StrictMode 双触发与无关重渲染
  useEffect(() => {
    if (justGeneratedRef.current) {
      justGeneratedRef.current = false
      lastLoadedSidRef.current = config.sessionId
      return
    }
    if (config.memoryMode === 'off') {
      lastLoadedSidRef.current = null
      return
    }
    if (!config.sessionId) return
    if (lastLoadedSidRef.current === config.sessionId) return
    lastLoadedSidRef.current = config.sessionId
    fetchMessages(config.sessionId).then((msgs) => {
      setMessages(msgs)
    })
  }, [config.sessionId, config.memoryMode, setMessages])

  const appendToInput = useCallback((text: string) => {
    setInputText((prev) => (prev ? prev + '\n\n' : '') + text)
  }, [])

  const sendMessage = async (text: string) => {
    if (!text.trim() || streaming) return
    const activeModel = getActiveModel(config)
    // 懒生成 sessionId：首次发消息时绑定，避免空串发到后端落盘成 sessions/.json 孤儿会话
    let sid = config.sessionId
    if (!sid) {
      sid = crypto.randomUUID()
      justGeneratedRef.current = true
      setConfig({ sessionId: sid })
    }
    addMessage({ role: 'user', content: text })
    addMessage({ role: 'assistant', content: '' })
    setStreaming(true)
    stoppedByUserRef.current = false
    const controller = new AbortController()
    abortRef.current = controller
    // 空闲超时：每收到一个流式事件就重置，长生成不会被误杀；
    // 只有超过 IDLE_TIMEOUT_MS 完全没收到任何数据时才判定超时
    const IDLE_TIMEOUT_MS = 120_000
    let timeout = setTimeout(() => controller.abort(), IDLE_TIMEOUT_MS)
    const resetIdleTimeout = () => {
      clearTimeout(timeout)
      timeout = setTimeout(() => controller.abort(), IDLE_TIMEOUT_MS)
    }
    try {
      const stream = chatStream(
        {
          message: text,
          session_id: sid,
          config: {
            provider: activeModel?.provider ?? '',
            base_url: activeModel?.baseUrl ?? '',
            api_key: activeModel?.apiKey ?? '',
            model: activeModel?.model ?? '',
            temperature: config.temperature,
            workspace: config.workspace,
            active_skills: config.activeSkills,
            system_prompt: config.systemPrompt,
            memory_mode: config.memoryMode,
            memory_turns: config.memoryTurns,
            web_search_enabled: config.webSearchEnabled,
          },
        },
        controller.signal
      )
      let fullContent = ''
      let choices: Choice[] | undefined
      for await (const event of stream) {
        resetIdleTimeout()
        if (event.type === 'token') {
          fullContent += event.content
          appendToken(event.content)
        } else if (event.type === 'choices') choices = event.choices
        else if (event.type === 'tool_start')
          appendToolStep({ name: event.name, args: event.args, status: 'running' })
        else if (event.type === 'tool_end')
          updateLastToolStep({ result: event.result, ok: event.ok, status: 'done' })
        else if (event.type === 'session') {
          // 后端回传实际使用的 sessionId（防御纵深：前端懒生成失败/绕过时由后端兜底）
          if (!sid) {
            sid = event.session_id
            setConfig({ sessionId: sid })
          }
        } else if (event.type === 'permission_request') {
          setPermission({
            requestId: event.request_id,
            name: event.name,
            args: event.args,
            reason: event.reason,
          })
          setRememberChoice(false)
        } else if (event.type === 'error') throw new Error(event.message)
      }
      const stripped = fullContent.replace(/```choices\n[\s\S]*?\n```\n?/g, '').trim()
      updateLastMessage(stripped, choices)
    } catch (e: unknown) {
      finalizeRunningTools()
      const isAbort = e instanceof Error && (e.name === 'AbortError' || /abort/i.test(e.message))
      if (isAbort) {
        if (stoppedByUserRef.current) {
          const partial = useStore.getState().messages.at(-1)?.content || ''
          updateLastMessage(partial + (partial ? '\n\n' : '') + '_(已停止)_')
        } else {
          updateLastMessage('错误: 响应超时（长时间未收到数据），请检查模型配置或网络')
        }
      } else {
        updateLastMessage(`错误: ${e instanceof Error ? e.message : String(e)}`)
      }
    } finally {
      clearTimeout(timeout)
      abortRef.current = null
      setStreaming(false)
    }
  }

  const handleStop = () => {
    stoppedByUserRef.current = true
    abortRef.current?.abort()
  }

  const handlePermission = async (allow: boolean) => {
    const p = permission
    if (!p) return
    setPermission(null)
    setRememberChoice(false)
    try {
      await respondPermission(p.requestId, allow, rememberChoice)
    } catch {
      // 响应失败：后端 60s 超时会按模式回退（default→deny），忽略
    }
  }

  const sendMessageRef = useRef(sendMessage)
  sendMessageRef.current = sendMessage
  const handleChoiceSelect = useCallback((id: string) => {
    sendMessageRef.current(`我选择 ${id}`)
  }, [])

  const handleSend = () => {
    if (inputText.trim()) {
      sendMessage(inputText.trim())
      setInputText('')
    }
  }

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      handleSend()
    }
  }

  const hasMessages = messages.length > 0

  const handleFileSelect = async (path: string) => {
    if (!config.workspace) return
    // 已打开则直接切换到该标签页
    const existingIdx = openFiles.findIndex((f) => f.path === path)
    if (existingIdx >= 0) {
      setActiveFileIndex(existingIdx)
      return
    }
    // 否则新开一个标签页(像浏览器打开新网页)
    try {
      const content = await fetchFileContent(config.workspace, path)
      const newFiles = [...openFiles, { path, content }]
      setOpenFiles(newFiles)
      setActiveFileIndex(newFiles.length - 1)
    } catch (e: unknown) {
      const newFiles = [
        ...openFiles,
        { path, content: `(无法读取文件: ${e instanceof Error ? e.message : String(e)})` },
      ]
      setOpenFiles(newFiles)
      setActiveFileIndex(newFiles.length - 1)
    }
  }

  // 关闭标签页(不点关闭就一直保留)
  const handleCloseFile = (index: number) => {
    const newFiles = openFiles.filter((_, i) => i !== index)
    setOpenFiles(newFiles)
    if (newFiles.length === 0) {
      setActiveFileIndex(-1)
    } else if (index <= activeFileIndex) {
      setActiveFileIndex(Math.max(0, activeFileIndex - 1))
    }
  }

  // 联网按钮:切换 webview 面板开关
  const handleToggleWebview = () => {
    setWebviewActive(!webviewActive)
  }

  const newSession = () => {
    setConfig({ sessionId: crypto.randomUUID() })
    resetMessages()
  }

  const handleSelectedToContext = () => {
    if (!config.workspace || selectedFiles.size === 0) return
    const refs = Array.from(selectedFiles)
      .map((f) => `@file:${f}`)
      .join(' ')
    appendToInput(refs)
    setSelectedFiles(new Set())
  }

  const handleEditorSelect = (text: string, filePath: string) => {
    appendToInput(`@file:${filePath}`)
  }

  return (
    <div className="h-full flex flex-col">
      {/* frameless 自定义标题栏（仅在 Electron 中显示） */}
      <WindowChrome />
      {/* §10.4 权限弹窗：流式循环被后端 await 阻塞期间仍可交互 */}
      {permission && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div
            className="w-full max-w-md rounded-2xl p-5 shadow-2xl border"
            style={{ background: 'var(--bg-secondary)', borderColor: 'var(--border)' }}
          >
            <p className="text-sm font-medium mb-3" style={{ color: 'var(--text)' }}>
              权限请求：<span className="font-mono">{permission.name}</span>
            </p>
            <p className="text-xs mb-3" style={{ color: 'var(--text-tertiary)' }}>
              {permission.reason}
            </p>
            <pre
              className="text-xs whitespace-pre-wrap break-all max-h-40 overflow-y-auto rounded-lg p-3 mb-4"
              style={{
                background: 'var(--bg)',
                color: 'var(--text-secondary)',
                border: '1px solid var(--border)',
              }}
            >
              {JSON.stringify(permission.args, null, 2)}
            </pre>
            <label
              className="flex items-center gap-2 text-xs mb-4 cursor-pointer"
              style={{ color: 'var(--text-secondary)' }}
            >
              <input
                type="checkbox"
                checked={rememberChoice}
                onChange={(e) => setRememberChoice(e.target.checked)}
              />
              记住我的选择
            </label>
            <div className="flex gap-2 justify-end">
              <button
                onClick={() => handlePermission(false)}
                className="px-4 py-2 rounded-xl text-xs transition-all hover:opacity-70"
                style={{ background: 'var(--bg)', color: 'var(--text)' }}
              >
                拒绝
              </button>
              <button
                onClick={() => handlePermission(true)}
                className="px-4 py-2 rounded-xl text-xs transition-all hover:opacity-70"
                style={{ background: 'var(--accent)', color: '#fff' }}
              >
                允许
              </button>
            </div>
          </div>
        </div>
      )}
      <div className="flex-1 flex overflow-hidden">
        {leftOpen && (
          <EnvironmentPanel
            config={config}
            setConfig={setConfig}
            selectedFiles={selectedFiles}
            setSelectedFiles={setSelectedFiles}
            onFileSelect={handleFileSelect}
            onSelectedToContext={handleSelectedToContext}
            webviewActive={webviewActive}
            setWebviewActive={setWebviewActive}
            onClose={() => setLeftOpen(false)}
            appendToInput={appendToInput}
          />
        )}
        {openFiles.length > 0 && (
          <aside className="shrink-0 border-r flex flex-col" style={{ width: '400px' }}>
            {/* 标签栏:像浏览器多标签,点文件开新页,不关不消失 */}
            <div
              className="flex overflow-x-auto border-b shrink-0"
              style={{ borderColor: 'var(--border)', background: 'var(--bg-secondary)' }}
            >
              {openFiles.map((file, i) => (
                <div
                  key={file.path}
                  onClick={() => setActiveFileIndex(i)}
                  className="flex items-center gap-1.5 px-3 py-2 text-xs cursor-pointer border-r shrink-0 max-w-[160px]"
                  style={{
                    borderColor: 'var(--border)',
                    background: i === activeFileIndex ? 'var(--bg)' : 'transparent',
                    color: i === activeFileIndex ? 'var(--text)' : 'var(--text-tertiary)',
                  }}
                >
                  <span className="truncate">{file.path.split('/').pop()}</span>
                  <button
                    onClick={(e) => {
                      e.stopPropagation()
                      handleCloseFile(i)
                    }}
                    className="p-0.5 rounded hover:opacity-60 shrink-0"
                    style={{ color: 'var(--text-tertiary)' }}
                  >
                    ✕
                  </button>
                </div>
              ))}
            </div>
            {/* 当前标签页的文件内容 */}
            {openFiles[activeFileIndex] && (
              <div className="flex-1 flex flex-col min-h-0">
                <FileEditor
                  wsPath={config.workspace || ''}
                  filePath={openFiles[activeFileIndex].path}
                  content={openFiles[activeFileIndex].content}
                  onClose={() => handleCloseFile(activeFileIndex)}
                  onSelect={handleEditorSelect}
                />
              </div>
            )}
          </aside>
        )}
        <div className="flex-1 flex flex-col overflow-hidden relative">
          {/* 左上角：环境 + 新对话 */}
          <div className="absolute top-2 left-2 z-20 flex items-center gap-1">
            <button
              onClick={() => setLeftOpen(true)}
              className="p-2 rounded-xl transition-all hover:opacity-70"
              style={{ background: 'var(--bg-secondary)', color: 'var(--text-tertiary)' }}
            >
              <Zap size={18} />
            </button>
            <button
              onClick={newSession}
              className="px-3 py-1.5 rounded-xl text-xs transition-all hover:opacity-70"
              style={{ background: 'var(--bg-secondary)', color: 'var(--text-tertiary)' }}
            >
              + 新对话
            </button>
          </div>
          {/* 右上角：网页 + 设置 */}
          <div className="absolute top-2 right-2 z-20 flex items-center gap-1">
            <button
              onClick={() => setWorkOpen(true)}
              className="p-2 rounded-xl transition-all hover:opacity-70"
              style={{ background: 'var(--bg-secondary)', color: 'var(--text-tertiary)' }}
            >
              <Globe size={18} />
            </button>
            <button
              onClick={() => setRightOpen(true)}
              className="p-2 rounded-xl transition-all hover:opacity-70"
              style={{ background: 'var(--bg-secondary)', color: 'var(--text-tertiary)' }}
            >
              <Settings size={18} />
            </button>
          </div>
          {!hasMessages ? (
            <div className="flex-1 flex items-center justify-center px-4">
              <div className="w-full max-w-2xl mx-auto text-center space-y-6">
                <p className="text-lg" style={{ color: 'var(--text-tertiary)' }}>
                  今天有什么想做的？
                </p>
                <InputArea
                  inputText={inputText}
                  setInputText={setInputText}
                  handleSend={handleSend}
                  handleKeyDown={handleKeyDown}
                  streaming={streaming}
                  inputRef={inputRef}
                  config={config}
                  setConfig={setConfig}
                  showModelPicker={showModelPicker}
                  setShowModelPicker={setShowModelPicker}
                  onOpenEnvironment={() => setLeftOpen(true)}
                  onOpenSettings={() => setRightOpen(true)}
                  onStop={handleStop}
                  webviewActive={webviewActive}
                  onToggleWebview={handleToggleWebview}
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
                        <div
                          className="w-1.5 h-1.5 rounded-full bg-[var(--accent)] animate-bounce"
                          style={{ animationDelay: '0ms' }}
                        />
                        <div
                          className="w-1.5 h-1.5 rounded-full bg-[var(--accent)] animate-bounce"
                          style={{ animationDelay: '150ms' }}
                        />
                        <div
                          className="w-1.5 h-1.5 rounded-full bg-[var(--accent)] animate-bounce"
                          style={{ animationDelay: '300ms' }}
                        />
                      </div>
                    )}
                    <div ref={msgEndRef} />
                  </div>
                </div>

                <div className="shrink-0 pb-4 pt-2 px-4">
                  <div className="max-w-2xl mx-auto">
                    <InputArea
                      inputText={inputText}
                      setInputText={setInputText}
                      handleSend={handleSend}
                      handleKeyDown={handleKeyDown}
                      streaming={streaming}
                      inputRef={inputRef}
                      config={config}
                      setConfig={setConfig}
                      showModelPicker={showModelPicker}
                      setShowModelPicker={setShowModelPicker}
                      onOpenEnvironment={() => setLeftOpen(true)}
                      onOpenSettings={() => setRightOpen(true)}
                      onStop={handleStop}
                      webviewActive={webviewActive}
                      onToggleWebview={handleToggleWebview}
                    />
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
        {rightOpen && (
          <SettingsPanel
            config={config}
            setConfig={setConfig}
            skills={skills}
            onClose={() => setRightOpen(false)}
          />
        )}
        {workOpen && (
          <aside
            className="shrink-0 border-l flex flex-col"
            style={{ width: '400px' }}
          >
            <div
              className="flex items-center justify-between px-4 py-3 border-b shrink-0"
              style={{ borderColor: 'var(--border)', background: 'var(--bg-secondary)' }}
            >
              <span className="text-sm font-semibold" style={{ color: 'var(--text)' }}>
                工作区
              </span>
              <button
                onClick={() => setWorkOpen(false)}
                className="p-1 rounded hover:opacity-60"
                title="关闭"
                style={{ color: 'var(--text-tertiary)' }}
              >
                ✕
              </button>
            </div>
            <div
              className="flex-1 overflow-auto p-4 text-xs"
              style={{ background: 'var(--bg)', color: 'var(--text-tertiary)' }}
            >
              工作区内容
            </div>
          </aside>
        )}
      </div>
    </div>
  )
}
