import { memo, useEffect, useLayoutEffect, useRef, useState, useCallback } from 'react'
import { useStore, type Choice, getActiveModel } from '../store'
import {
  chatStream,
  fetchSkills,
  fetchFileContent,
  fetchMessages,
  respondPermission,
  getResumeStatus,
  discardResume,
  formatCost,
  formatTokens,
  type Skill,
  type ResumeStatus,
  type SessionUsageSummary,
} from '../api'

import { Zap, Settings, Globe } from 'lucide-react'
import WindowChrome from '../components/WindowChrome'
import FileEditor from '../components/FileEditor'
import { InputArea } from '../components/chat/InputArea'
import { MessageBubble } from '../components/chat/MessageBubble'
import { EnvironmentPanel } from '../components/workspace/EnvironmentPanel'
import { BrowserPanel } from '../components/workspace/BrowserPanel'
import { SettingsPanel } from '../components/settings/SettingsPanel'

// 流式输出期间父组件每帧都会重渲染：面板组件用 memo 隔离，避免文件树/网页/设置面板跟着逐帧重绘
const MemoEnvironmentPanel = memo(EnvironmentPanel)
const MemoBrowserPanel = memo(BrowserPanel)
const MemoSettingsPanel = memo(SettingsPanel)
const MemoFileEditor = memo(FileEditor)

export default function ChatPage() {
  // 逐字段订阅：避免 store 任意状态变化（backendReady/dark 等）都触发整页重渲染
  const config = useStore((s) => s.config)
  const setConfig = useStore((s) => s.setConfig)
  const messages = useStore((s) => s.messages)
  const addMessage = useStore((s) => s.addMessage)
  const setMessages = useStore((s) => s.setMessages)
  const appendToken = useStore((s) => s.appendToken)
  const updateLastMessage = useStore((s) => s.updateLastMessage)
  const appendToolStep = useStore((s) => s.appendToolStep)
  const updateLastToolStep = useStore((s) => s.updateLastToolStep)
  const finalizeRunningTools = useStore((s) => s.finalizeRunningTools)
  const streaming = useStore((s) => s.streaming)
  const setStreaming = useStore((s) => s.setStreaming)
  const resetMessages = useStore((s) => s.resetMessages)

  const [leftOpen, setLeftOpen] = useState(false)
  const [rightOpen, setRightOpen] = useState(false)
  const [workOpen, setWorkOpen] = useState(false)
  // T1.2 本次会话累计用量（done 事件携带）；切换会话时清零
  const [sessionUsage, setSessionUsage] = useState<SessionUsageSummary | null>(null)
  const [skills, setSkills] = useState<Skill[]>([])
  const [inputText, setInputText] = useState('')
  const [showModelPicker, setShowModelPicker] = useState(false)
  const scrollContainerRef = useRef<HTMLDivElement>(null)
  // 是否贴底跟随（用户上翻查看历史时不再强行拉回底部）
  const stickToBottomRef = useRef(true)
  // 流式 token 按动画帧批处理：一帧最多一次 store 更新/重渲染，避免逐 token 抖动
  const tokenBufferRef = useRef('')
  const tokenRafRef = useRef<number | null>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const abortRef = useRef<AbortController | null>(null)
  const stoppedByUserRef = useRef(false)
  // 懒生成 sessionId 时置 true，让下方 fetchMessages effect 跳过本次，避免返回 [] 清空刚发的消息
  const justGeneratedRef = useRef(false)
  // 记录已加载过历史的 sessionId，做幂等守卫，挡 StrictMode 双触发与无关重渲染
  const lastLoadedSidRef = useRef<string | null>(null)
  // §14.2 崩溃恢复：会话有遗留 activeTurn 时显示恢复条（进程崩溃现场）
  const [resumeInfo, setResumeInfo] = useState<ResumeStatus | null>(null)

  const [openFiles, setOpenFiles] = useState<Array<{ path: string; content: string }>>([])
  const [activeFileIndex, setActiveFileIndex] = useState(0)
  const [selectedFiles, setSelectedFiles] = useState<Set<string>>(new Set())
  const [webviewActive, setWebviewActive] = useState(false)

  // 文件编辑器面板宽度：右侧拖拽手柄自由调节（不限制最大；仅保留极小下界防止面板拖消失）
  const [editorPanelWidth, setEditorPanelWidth] = useState(400)
  const editorResizingRef = useRef(false)
  const editorStartXRef = useRef(0)
  const editorStartWidthRef = useRef(0)

  const onEditorResizeStart = (e: React.MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    editorResizingRef.current = true
    editorStartXRef.current = e.clientX
    editorStartWidthRef.current = editorPanelWidth
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
    document.addEventListener('mousemove', onEditorResizeMove)
    document.addEventListener('mouseup', onEditorResizeEnd)
  }

  const onEditorResizeMove = (e: MouseEvent) => {
    if (!editorResizingRef.current) return
    // 面板在左侧，向右拖增大宽度 → (clientX - startX)
    const delta = e.clientX - editorStartXRef.current
    const next = Math.max(40, editorStartWidthRef.current + delta)
    setEditorPanelWidth(next)
  }

  const onEditorResizeEnd = () => {
    editorResizingRef.current = false
    document.body.style.cursor = ''
    document.body.style.userSelect = ''
    document.removeEventListener('mousemove', onEditorResizeMove)
    document.removeEventListener('mouseup', onEditorResizeEnd)
  }

  useEffect(() => {
    return () => {
      document.removeEventListener('mousemove', onEditorResizeMove)
      document.removeEventListener('mouseup', onEditorResizeEnd)
    }
  }, [])
  // 内置浏览器面板：大模型调用 web_fetch 时自动打开对应网址
  const [browserUrl, setBrowserUrl] = useState('')
  // §10.4 权限弹窗：permission_request 事件驱动；流式循环被后端 await 阻塞时仍可交互
  const [permission, setPermission] = useState<{
    requestId: string
    name: string
    args?: Record<string, unknown>
    reason: string
  } | null>(null)
  const [rememberChoice, setRememberChoice] = useState(false)

  const onMessagesScroll = useCallback(() => {
    const el = scrollContainerRef.current
    if (!el) return
    stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80
  }, [])
  // 贴底时用瞬时滚动（不再每 token 重启动 smooth 动画，避免卡顿）；用户上翻时不打扰
  useLayoutEffect(() => {
    if (!stickToBottomRef.current) return
    const el = scrollContainerRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [messages])
  useEffect(() => {
    if (!streaming) inputRef.current?.focus()
  }, [streaming])

  useEffect(() => {
    fetchSkills()
      .then(setSkills)
      .catch(() => {})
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
    fetchMessages(config.sessionId)
      .then((msgs) => {
        setMessages(msgs)
      })
      .catch(() => {})
  }, [config.sessionId, config.memoryMode, setMessages])

  // §14.2 崩溃恢复检测：memoryMode 开启且存在崩溃遗留 turn 时提示恢复
  useEffect(() => {
    if (config.memoryMode === 'off' || !config.sessionId) return
    let cancelled = false
    getResumeStatus(config.sessionId)
      .then((info) => {
        if (!cancelled) setResumeInfo(info && info.resume_available ? info : null)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [config.sessionId, config.memoryMode])

  // T1.2 切换会话时清零用量展示（done 事件会在新一轮结束覆盖）
  useEffect(() => {
    setSessionUsage(null)
  }, [config.sessionId])

  const appendToInput = useCallback((text: string) => {
    setInputText((prev) => (prev ? prev + '\n\n' : '') + text)
  }, [])

  const cancelTokenBuffer = useCallback(() => {
    if (tokenRafRef.current != null) {
      cancelAnimationFrame(tokenRafRef.current)
      tokenRafRef.current = null
    }
    tokenBufferRef.current = ''
  }, [])
  const flushTokenBuffer = useCallback(() => {
    if (tokenRafRef.current != null) {
      cancelAnimationFrame(tokenRafRef.current)
      tokenRafRef.current = null
    }
    const buffered = tokenBufferRef.current
    tokenBufferRef.current = ''
    if (buffered) appendToken(buffered)
  }, [appendToken])
  const queueToken = useCallback(
    (chunk: string) => {
      tokenBufferRef.current += chunk
      if (tokenRafRef.current != null) return
      tokenRafRef.current = requestAnimationFrame(() => {
        tokenRafRef.current = null
        const buffered = tokenBufferRef.current
        tokenBufferRef.current = ''
        if (buffered) appendToken(buffered)
      })
    },
    [appendToken]
  )
  useEffect(() => cancelTokenBuffer, [cancelTokenBuffer])

  const sendMessage = async (text: string, opts?: { resume?: boolean }) => {
    if (!text.trim() || streaming) return
    const activeModel = getActiveModel(config)
    // §14.2 崩溃恢复：resume=true 时后端以 activeTurn 现场为上下文基座继续（不走 LLM 重放）
    const resume = opts?.resume === true
    if (resume) setResumeInfo(null)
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
    stickToBottomRef.current = true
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
            expert_id: config.expertId,
            expert_auto_evolve: config.expertAutoEvolve,
            system_prompt: config.systemPrompt,
            memory_mode: config.memoryMode,
            memory_turns: config.memoryTurns,
            contextWindow: config.contextWindow,
            permission_mode: config.permissionMode,
            resume,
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
          queueToken(event.content)
        } else if (event.type === 'choices') choices = event.choices
        else if (event.type === 'tool_start') {
          appendToolStep({ name: event.name, args: event.args, status: 'running' })
          // 大模型调用 web_fetch / open_browser 时，自动在右侧浏览器面板打开网址
          if ((event.name === 'web_fetch' || event.name === 'open_browser') && event.args?.url) {
            setBrowserUrl(String(event.args.url))
            setWorkOpen(true)
          }
        } else if (event.type === 'tool_end')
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
        } else if (event.type === 'done') {
          setSessionUsage(event.usage ?? null)
        } else if (event.type === 'error') throw new Error(event.message)
      }
      cancelTokenBuffer()
      const stripped = fullContent.replace(/```choices\n[\s\S]*?\n```\n?/g, '').trim()
      updateLastMessage(stripped, choices)
    } catch (e: unknown) {
      // 已被"新对话/新请求"取代的旧流：不再改当前消息状态（避免旧内容写进新会话）
      if (abortRef.current !== controller) return
      flushTokenBuffer()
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
      cancelTokenBuffer()
      if (abortRef.current === controller) {
        abortRef.current = null
        setStreaming(false)
      }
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

  // §14.2 崩溃恢复：恢复续跑（后端以 activeTurn 现场为基座，不走 LLM 重放）
  const handleResume = () => {
    sendMessage('（恢复会话）请从上次中断的地方继续，完成未完成的工作。', { resume: true })
  }

  // §14.2 崩溃恢复：放弃现场（清 activeTurn，避免下次仍提示）
  const handleDiscardResume = async () => {
    if (config.sessionId) await discardResume(config.sessionId)
    setResumeInfo(null)
  }

  const sendMessageRef = useRef(sendMessage)
  sendMessageRef.current = sendMessage
  const handleChoiceSelect = useCallback((id: string) => {
    sendMessageRef.current(`我选择 ${id}`)
  }, [])

  const handleSend = () => {
    // 生成中按 Enter 不发送、也不清空输入框（避免用户输入被静默丢弃）
    if (streaming) return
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

  const handleFileSelect = useCallback(async (path: string) => {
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
  }, [config.workspace, openFiles])

  // 关闭标签页(不点关闭就一直保留)
  const handleCloseFile = useCallback((index: number) => {
    const newFiles = openFiles.filter((_, i) => i !== index)
    setOpenFiles(newFiles)
    if (newFiles.length === 0) {
      setActiveFileIndex(-1)
    } else if (index <= activeFileIndex) {
      setActiveFileIndex(Math.max(0, activeFileIndex - 1))
    }
  }, [openFiles, activeFileIndex])

  // 联网按钮:切换 webview 面板开关
  const handleToggleWebview = useCallback(() => {
    setWebviewActive((prev) => !prev)
  }, [])

  const newSession = useCallback(() => {
    // 生成中开新对话：先中止当前流，避免旧 token 写入新会话
    cancelTokenBuffer()
    if (abortRef.current) {
      stoppedByUserRef.current = true
      abortRef.current.abort()
    }
    setConfig({ sessionId: crypto.randomUUID() })
    resetMessages()
  }, [cancelTokenBuffer, setConfig, resetMessages])

  const handleSelectedToContext = useCallback(() => {
    if (!config.workspace || selectedFiles.size === 0) return
    const refs = Array.from(selectedFiles)
      .map((f) => `@file:${f}`)
      .join(' ')
    appendToInput(refs)
    setSelectedFiles(new Set())
  }, [config.workspace, selectedFiles, appendToInput, setSelectedFiles])

  const handleEditorSelect = useCallback((_text: string, filePath: string) => {
    appendToInput(`@file:${filePath}`)
  }, [appendToInput])

  const closeLeftPanel = useCallback(() => setLeftOpen(false), [])
  const closeRightPanel = useCallback(() => setRightOpen(false), [])
  const closeBrowserPanel = useCallback(() => setWorkOpen(false), [])
  const openLeftPanel = useCallback(() => setLeftOpen(true), [])
  const openRightPanel = useCallback(() => setRightOpen(true), [])
  const openBrowserPanel = useCallback(() => setWorkOpen(true), [])
  const closeActiveFile = useCallback(
    () => handleCloseFile(activeFileIndex),
    [handleCloseFile, activeFileIndex]
  )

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
          <MemoEnvironmentPanel
            config={config}
            setConfig={setConfig}
            selectedFiles={selectedFiles}
            setSelectedFiles={setSelectedFiles}
            onFileSelect={handleFileSelect}
            onSelectedToContext={handleSelectedToContext}
            webviewActive={webviewActive}
            setWebviewActive={setWebviewActive}
            onClose={closeLeftPanel}
            appendToInput={appendToInput}
          />
        )}
        {openFiles.length > 0 && (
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
                <MemoFileEditor
                  wsPath={config.workspace || ''}
                  filePath={openFiles[activeFileIndex].path}
                  content={openFiles[activeFileIndex].content}
                  onClose={closeActiveFile}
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
              onClick={openLeftPanel}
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
              onClick={openBrowserPanel}
              className="p-2 rounded-xl transition-all hover:opacity-70"
              style={{ background: 'var(--bg-secondary)', color: 'var(--text-tertiary)' }}
            >
              <Globe size={18} />
            </button>
            <button
              onClick={openRightPanel}
              className="p-2 rounded-xl transition-all hover:opacity-70"
              style={{ background: 'var(--bg-secondary)', color: 'var(--text-tertiary)' }}
            >
              <Settings size={18} />
            </button>
          </div>
          {/* §14.2 崩溃恢复条：进程崩溃遗留的未完成 turn */}
          {resumeInfo && (
            <div className="w-full max-w-2xl mx-auto mt-3 px-4 shrink-0">
              <div
                className="flex items-center justify-between gap-3 px-4 py-3 rounded-xl border text-xs"
                style={{ background: 'var(--bg-secondary)', borderColor: 'var(--border)' }}
              >
                <div className="min-w-0">
                  <p className="font-medium" style={{ color: 'var(--text)' }}>
                    检测到未完成的会话（第 {resumeInfo.turn_n} 轮，可能因进程中断遗留）
                  </p>
                  {resumeInfo.last_message?.content && (
                    <p className="truncate mt-0.5" style={{ color: 'var(--text-tertiary)' }}>
                      {resumeInfo.last_message.content}
                    </p>
                  )}
                </div>
                <div className="flex gap-2 shrink-0">
                  <button
                    onClick={handleDiscardResume}
                    className="px-3 py-1.5 rounded-lg transition-all hover:opacity-70"
                    style={{ background: 'var(--bg)', color: 'var(--text-secondary)' }}
                  >
                    放弃
                  </button>
                  <button
                    onClick={handleResume}
                    className="px-3 py-1.5 rounded-lg transition-all hover:opacity-70"
                    style={{ background: 'var(--accent)', color: '#fff' }}
                  >
                    恢复
                  </button>
                </div>
              </div>
            </div>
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
                  onOpenEnvironment={openLeftPanel}
                  onOpenSettings={openRightPanel}
                  onStop={handleStop}
                  webviewActive={webviewActive}
                  onToggleWebview={handleToggleWebview}
                />
              </div>
            </div>
          ) : (
            <div className="flex-1 flex overflow-hidden">
              <div className="flex-1 flex flex-col overflow-hidden">
                <div
                  ref={scrollContainerRef}
                  onScroll={onMessagesScroll}
                  className="flex-1 overflow-y-auto px-4"
                >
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
                      onOpenEnvironment={openLeftPanel}
                      onOpenSettings={openRightPanel}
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
          <MemoSettingsPanel
            config={config}
            setConfig={setConfig}
            skills={skills}
            onClose={closeRightPanel}
          />
        )}
        {workOpen && (
          <MemoBrowserPanel
            url={browserUrl}
            onClose={closeBrowserPanel}
            appendToInput={appendToInput}
          />
        )}
      </div>
    </div>
  )
}
