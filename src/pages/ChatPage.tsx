import { useEffect, useRef, useState, useCallback } from 'react'
import { useStore } from '../store'
import { fetchSkills, fetchFileContent, formatCost, formatTokens, type Skill } from '../api'

import { Zap, Settings, Globe } from 'lucide-react'
import WindowChrome from '../components/WindowChrome'
import FileEditor from '../components/FileEditor'
import { InputArea } from '../components/chat/InputArea'
import { MessageBubble } from '../components/chat/MessageBubble'
import { EnvironmentPanel } from '../components/workspace/EnvironmentPanel'
import { BrowserPanel } from '../components/workspace/BrowserPanel'
import { SettingsPanel } from '../components/settings/SettingsPanel'
import { useResizablePanel } from '../hooks/useResizablePanel'
import { useChatStream } from '../hooks/useChatStream'
import { PermissionDialog } from '../components/chat/PermissionDialog'
import { SessionRestore } from '../components/chat/SessionRestore'
import WorkModePage from './WorkModePage'

export default function ChatPage() {
  const store = useStore()
  const { config, setConfig, messages, streaming, resetMessages } = store

  const [mode, setMode] = useState<'chat' | 'work'>('chat')
  const [leftOpen, setLeftOpen] = useState(false)
  const [rightOpen, setRightOpen] = useState(false)
  const [workOpen, setWorkOpen] = useState(false)
  const [skills, setSkills] = useState<Skill[]>([])
  const [inputText, setInputText] = useState('')
  const [showModelPicker, setShowModelPicker] = useState(false)
  const msgEndRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)

  const [openFiles, setOpenFiles] = useState<Array<{ path: string; content: string }>>([])
  const [activeFileIndex, setActiveFileIndex] = useState(0)
  const [selectedFiles, setSelectedFiles] = useState<Set<string>>(new Set())
  const [webviewActive, setWebviewActive] = useState(false)

  // 文件编辑器面板宽度：右侧拖拽手柄自由调节（仅保留极小下界防止面板拖消失）
  const { width: editorPanelWidth, onResizeStart: onEditorResizeStart } = useResizablePanel({
    initialWidth: 400,
    minWidth: 40,
    side: 'left',
  })
  // 内置浏览器面板：大模型调用 web_fetch 时自动打开对应网址
  const [browserUrl, setBrowserUrl] = useState('')

  // 聊天流式逻辑（抽出到 hook）：历史/恢复/权限/用量/发送
  const {
    sessionUsage,
    permission,
    rememberChoice,
    setRememberChoice,
    resumeInfo,
    sendMessage,
    handleStop,
    handlePermission,
    handleResume,
    handleDiscardResume,
    handleChoiceSelect,
  } = useChatStream({
    config,
    actions: store,
    onBrowserUrl: (url) => {
      setBrowserUrl(url)
      setWorkOpen(true)
    },
  })


  useEffect(() => {
    msgEndRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [messages])
  useEffect(() => {
    if (!streaming) inputRef.current?.focus()
  }, [streaming])

  useEffect(() => {
    fetchSkills().then(setSkills)
  }, [])

  const appendToInput = useCallback((text: string) => {
    setInputText((prev) => (prev ? prev + '\n\n' : '') + text)
  }, [])

  const handleSend = () => {
    if (inputText.trim()) {
      sendMessage(inputText.trim())
      setInputText('')
    }
  }

  const handleKeyDown = (e: React.KeyboardEvent) => {
    // 中文输入法候选词确认时 Enter 处于 composition 状态，不触发发送（T0.6 IME 修复）
    if (e.nativeEvent.isComposing) return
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
      {/* 模式切换栏：对话 / 工作 */}
      <div
        className="flex items-center gap-1 px-3 py-1 border-b shrink-0"
        style={{ borderColor: 'var(--border)', background: 'var(--bg-secondary)' }}
      >
        {(
          [
            ['chat', '对话'],
            ['work', '工作'],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            onClick={() => setMode(key)}
            className="px-3 py-1 rounded-lg text-xs transition-all"
            style={{
              background: mode === key ? 'var(--accent)' : 'transparent',
              color: mode === key ? '#fff' : 'var(--text-tertiary)',
            }}
          >
            {label}
          </button>
        ))}
      </div>
      {permission && (
        <PermissionDialog
          permission={permission}
          rememberChoice={rememberChoice}
          setRememberChoice={setRememberChoice}
          onDecide={handlePermission}
        />
      )}
      <div className="flex-1 flex overflow-hidden">
        {mode === 'chat' && leftOpen && (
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
        {mode === 'chat' && openFiles.length > 0 && (
          <aside
            className="shrink-0 border-r relative flex flex-col overflow-hidden"
            style={{ width: editorPanelWidth }}
          >
            {/* 右侧拖拽手柄：拖动调节面板宽度 */}
            <div
              onMouseDown={onEditorResizeStart}
              className="absolute right-0 top-0 bottom-0 z-30 cursor-col-resize group"
              style={{ width: '6px' }}
              title="拖动调节宽度"
            >
              <div
                className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 w-0.5 h-8 rounded-full transition-all group-hover:h-12 group-hover:w-1"
                style={{ background: 'var(--text-tertiary)', opacity: 0.3 }}
              />
            </div>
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
        <div
          className="flex-1 flex flex-col overflow-hidden relative"
          style={{ display: mode === 'chat' ? 'flex' : 'none' }}
        >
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
          {resumeInfo && (
            <SessionRestore info={resumeInfo} onResume={handleResume} onDiscard={handleDiscardResume} />
          )}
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
                    {sessionUsage && sessionUsage.requests > 0 && (
                      <div
                        className="text-[10px] px-3 py-1.5 rounded-lg w-fit"
                        style={{ background: 'var(--bg-secondary)', color: 'var(--text-tertiary)' }}
                      >
                        本次会话已用 {formatTokens(sessionUsage.total_tokens)} tokens
                        {sessionUsage.cost_usd > 0 ? ` · ${formatCost(sessionUsage.cost_usd)}` : ''}
                        {sessionUsage.model ? `（${sessionUsage.model}）` : ''}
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
        <WorkModePage config={config} setConfig={setConfig} visible={mode === 'work'} />
        {mode === 'chat' && rightOpen && (
          <SettingsPanel
            config={config}
            setConfig={setConfig}
            skills={skills}
            onClose={() => setRightOpen(false)}
          />
        )}
        {mode === 'chat' && workOpen && (
          <BrowserPanel
            url={browserUrl}
            onClose={() => setWorkOpen(false)}
            appendToInput={appendToInput}
          />
        )}
      </div>
    </div>
  )
}
