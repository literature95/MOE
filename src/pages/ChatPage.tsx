import { useEffect, useRef, useState, useCallback } from 'react'
import { useStore, type Choice, getActiveModel } from '../store'
import { chatStream, fetchSkills, fetchFileContent, fetchMessages, type Skill } from '../api'

import { Zap, Settings } from 'lucide-react'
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

  const [openFile, setOpenFile] = useState<{ path: string; content: string } | null>(null)
  const [editorCollapsed, setEditorCollapsed] = useState(false)
  const [selectedFiles, setSelectedFiles] = useState<Set<string>>(new Set())
  const [webviewActive, setWebviewActive] = useState(false)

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

  const pickWorkspace = useCallback(async () => {
    const ea = window.electronAPI
    if (ea) {
      const dir = await ea.openDir()
      if (dir) setConfig({ workspace: dir })
    } else {
      const inp = document.createElement('input')
      inp.type = 'file'
      inp.webkitdirectory = true
      inp.onchange = () => {
        if (inp.files && inp.files.length > 0) {
          const first = inp.files[0]
          const fp = (first as File & { path?: string }).path || ''
          const fullPath = fp
            ? fp.substring(0, fp.length - first.name.length).replace(/[/\\]$/, '')
            : first.webkitRelativePath.split('/')[0]
          setConfig({
            workspace: fullPath,
            workspaceFiles: Array.from(inp.files).map((f) => f.webkitRelativePath || f.name),
          })
        }
      }
      inp.click()
    }
  }, [setConfig])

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
    try {
      const content = await fetchFileContent(config.workspace, path)
      setOpenFile({ path, content })
    } catch (e: unknown) {
      setOpenFile({
        path,
        content: `(无法读取文件: ${e instanceof Error ? e.message : String(e)})`,
      })
    }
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
      <div className="shrink-0 flex items-center justify-between px-4 py-2">
        <div className="flex items-center gap-1">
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
        <button
          onClick={() => setRightOpen(true)}
          className="p-2 rounded-xl transition-all hover:opacity-70"
          style={{ background: 'var(--bg-secondary)', color: 'var(--text-tertiary)' }}
        >
          <Settings size={18} />
        </button>
      </div>

      <div className="flex-1 flex flex-col overflow-hidden">
        {!hasMessages && !openFile ? (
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
                pickWorkspace={pickWorkspace}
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
                    pickWorkspace={pickWorkspace}
                    onOpenSettings={() => setRightOpen(true)}
                    onStop={handleStop}
                  />
                </div>
              </div>
            </div>

            {openFile && (
              <div
                className="shrink-0 border-l transition-all"
                style={{ width: editorCollapsed ? '40px' : '400px' }}
              >
                <FileEditor
                  wsPath={config.workspace || ''}
                  filePath={openFile.path}
                  content={openFile.content}
                  collapsed={editorCollapsed}
                  onToggleCollapse={() => setEditorCollapsed((v) => !v)}
                  onClose={() => {
                    setOpenFile(null)
                    setEditorCollapsed(false)
                  }}
                  onSelect={handleEditorSelect}
                />
              </div>
            )}
          </div>
        )}
      </div>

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
      {rightOpen && (
        <SettingsPanel
          config={config}
          setConfig={setConfig}
          skills={skills}
          onClose={() => setRightOpen(false)}
        />
      )}
    </div>
  )
}
