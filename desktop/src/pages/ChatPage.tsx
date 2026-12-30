import { memo, useEffect, useLayoutEffect, useRef, useState, useCallback } from 'react'
import { useStore } from '../store'
import {
  fetchFileContent,
  fetchWorkAsset,
  formatCost,
  formatTokens,
  ensureWorkInputDoc,
  saveWorkAsset,
} from '../api'

import { Zap, Globe } from 'lucide-react'
import WindowChrome from '../components/WindowChrome'
import FileEditor from '../components/FileEditor'
import { InputArea, type QuickModes } from '../components/chat/InputArea'
import { MoeLogo } from '../components/MoeLogo'
import { type RichRefInputHandle } from '../components/work/RichRefInput'
import { MessageBubble } from '../components/chat/MessageBubble'
import { EnvironmentPanel } from '../components/workspace/EnvironmentPanel'
import { BrowserPanel } from '../components/workspace/BrowserPanel'
import { SettingsPanel, type SettingsTabKey } from '../components/settings/SettingsPanel'
import { useResizablePanel } from '../hooks/useResizablePanel'
import { useChatStream } from '../hooks/useChatStream'
import { PermissionDialog } from '../components/chat/PermissionDialog'
import { SessionRestore } from '../components/chat/SessionRestore'
import WorkModePage from './WorkModePage'
import ExpertPage from './ExpertPage'
import ExpertLibraryPage from './ExpertLibraryPage'
import CollabPage from './CollabPage'
import ModelPage from './ModelPage'
import FinetunePage from './FinetunePage'
import DatabasePage from './DatabasePage'
import HtmlWorldPage from './HtmlWorldPage'

// 流式输出期间父组件每帧都会重渲染：面板组件用 memo 隔离，避免文件树/网页/设置面板跟着逐帧重绘
const MemoEnvironmentPanel = memo(EnvironmentPanel)
const MemoBrowserPanel = memo(BrowserPanel)
const MemoSettingsPanel = memo(SettingsPanel)
const MemoFileEditor = memo(FileEditor)

const DIRECT_SETTINGS = new Set<SettingsTabKey>([
  'memory', 'permission', 'mcp', 'context', 'routing', 'ocr',
])

const MAX_IMAGE_BYTES = 5 * 1024 * 1024
const LOCAL_IMAGE_RE = /!\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+["'][^"']*["'])?\s*\)/g
const FILE_REF_RE = /@file:([^\s]+)/g
const LOCAL_IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|svg|ico)$/i

/** 提取输入文本中的本地图片引用路径（@file:图片 与旧版 Markdown 图片） */
function extractLocalImageRefs(content: string): string[] {
  const refs: string[] = []
  const add = (p: string) => {
    if (!p || /^(https?:|data:)/i.test(p)) return
    if (!refs.includes(p)) refs.push(p)
  }
  let m: RegExpExecArray | null
  LOCAL_IMAGE_RE.lastIndex = 0
  while ((m = LOCAL_IMAGE_RE.exec(content)) !== null) {
    add(m[1].trim())
  }
  const fileRe = new RegExp(FILE_REF_RE.source, 'g')
  while ((m = fileRe.exec(content)) !== null) {
    const p = m[1].trim()
    if (LOCAL_IMAGE_EXT_RE.test(p)) add(p)
  }
  return refs
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result || ''))
    reader.onerror = () => reject(new Error('读取图片失败'))
    reader.readAsDataURL(file)
  })
}

export default function ChatPage() {
  const store = useStore()
  const { config, setConfig, messages, streaming, resetMessages } = store

  const [mode, setMode] = useState<
    'chat' | 'work' | 'task' | 'expert' |
    'memory' | 'permission' | 'mcp' | 'context' | 'routing' | 'ocr' |
    'model' | 'database' | 'finetune' | 'collab' | 'html' | 'settings'
  >('chat')
  const [leftOpen, setLeftOpen] = useState(false)
  const [workOpen, setWorkOpen] = useState(false)
  const [inputText, setInputText] = useState('')
  const [showModelPicker, setShowModelPicker] = useState(false)
  const scrollContainerRef = useRef<HTMLDivElement>(null)
  // 是否贴底跟随（用户上翻查看历史时不再强行拉回底部）
  const stickToBottomRef = useRef(true)
  const inputRef = useRef<RichRefInputHandle>(null)
  const [imageThumbs, setImageThumbs] = useState<Record<string, string>>({})
  const imageThumbsRef = useRef<Record<string, string>>({})
  const pendingThumbsRef = useRef<Set<string>>(new Set())
  imageThumbsRef.current = imageThumbs

  const [openFiles, setOpenFiles] = useState<Array<{ path: string; content: string }>>([])
  const [activeFileIndex, setActiveFileIndex] = useState(0)
  const [selectedFiles, setSelectedFiles] = useState<Set<string>>(new Set())
  const [webviewActive, setWebviewActive] = useState(true)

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
    abortForNewSession,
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
    if (streaming) stickToBottomRef.current = true
  }, [streaming])
  useEffect(() => {
    if (!streaming) inputRef.current?.focus()
  }, [streaming])

  // 输入框中的本地图片引用（用于悬停预览小图）
  const ws = config.workspace || ''
  const inputImageRefs = extractLocalImageRefs(inputText)
  const inputImageRefsKey = inputImageRefs.join('|')
  useEffect(() => {
    setImageThumbs({})
    imageThumbsRef.current = {}
    pendingThumbsRef.current.clear()
  }, [ws])
  useEffect(() => {
    if (!ws || !inputImageRefsKey) return
    let alive = true
    for (const ref of inputImageRefsKey.split('|')) {
      if (!ref || imageThumbsRef.current[ref] !== undefined || pendingThumbsRef.current.has(ref)) {
        continue
      }
      pendingThumbsRef.current.add(ref)
      fetchWorkAsset(ws, ref)
        .then((url) => {
          pendingThumbsRef.current.delete(ref)
          if (alive) setImageThumbs((prev) => ({ ...prev, [ref]: url }))
        })
        .catch(() => {
          pendingThumbsRef.current.delete(ref)
        })
    }
    return () => {
      alive = false
    }
  }, [ws, inputImageRefsKey])

  /** 在输入框光标处插入若干片段（未聚焦时用最后光标位置，自动处理引用同行与换行） */
  const appendSnippets = useCallback((snippets: string[]) => {
    if (!snippets.length) return
    if (inputRef.current) {
      inputRef.current.insertSnippets(snippets)
      return
    }
    const allRefs = snippets.every((s) => /^@file:[^\s]+$/.test(s))
    const block = snippets.join(allRefs ? ' ' : '\n')
    setInputText((prev) => (prev ? prev + (allRefs ? ' ' : '\n\n') : '') + block)
  }, [])

  const appendToInput = useCallback(
    (text: string) => {
      appendSnippets([text])
    },
    [appendSnippets]
  )

  /** 把粘贴/拖入的图片保存到工作区 input/input-assets/，并在光标处插入 @file: 引用 */
  const insertImages = useCallback(
    async (files: File[]) => {
      const w = config.workspace || ''
      if (!w) {
        alert('请先选择工作空间后再插入图片')
        return
      }
      const snippets: string[] = []
      for (const file of files) {
        if (!file.type.startsWith('image/')) continue
        if (file.size > MAX_IMAGE_BYTES) {
          alert(`图片 ${file.name || ''} 超过 5MB 限制，未插入`)
          continue
        }
        try {
          const dataUrl = await readFileAsDataUrl(file)
          const saved = await saveWorkAsset(w, dataUrl, file.name || 'image')
          if (!saved.ok) {
            alert(`保存图片失败：${saved.error}`)
            continue
          }
          snippets.push(`@file:${saved.path}`)
          setImageThumbs((prev) => {
            const next = { ...prev, [saved.path]: dataUrl }
            imageThumbsRef.current = next
            return next
          })
        } catch (e: unknown) {
          alert(`插入图片失败：${e instanceof Error ? e.message : String(e)}`)
        }
      }
      if (snippets.length) appendSnippets(snippets)
    },
    [config.workspace, appendSnippets]
  )

  const handleSend = (modes?: QuickModes) => {
    // 生成中按 Enter 不发送、也不清空输入框（避免用户输入被静默丢弃）
    if (streaming) return
    if (inputText.trim()) {
      stickToBottomRef.current = true
      // 快捷能力开关作为额外系统指令随本次请求下发，不污染用户消息文本
      const hints: string[] = []
      if (modes?.deepThink) {
        hints.push('请进行逐步、深入的分析：先拆解问题，再逐项推理，最后给出结论；不要只给结论。')
      }
      if (modes?.webSearch) {
        hints.push(
          '回答涉及事实、时效或外部信息时，优先使用 web_search 工具联网检索，基于结果作答并标注来源；搜不到就如实说明。'
        )
      }
      sendMessage(inputText.trim(), { extraSystemPrompt: hints.join('\n') || undefined })
      setInputText('')
    }
  }

  const hasMessages = messages.length > 0

  const handleFileSelect = useCallback(
    async (path: string) => {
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
    },
    [config.workspace, openFiles]
  )

  // 关闭标签页(不点关闭就一直保留)
  const handleCloseFile = useCallback(
    (index: number) => {
      const newFiles = openFiles.filter((_, i) => i !== index)
      setOpenFiles(newFiles)
      if (newFiles.length === 0) {
        setActiveFileIndex(-1)
      } else if (index <= activeFileIndex) {
        setActiveFileIndex(Math.max(0, activeFileIndex - 1))
      }
    },
    [openFiles, activeFileIndex]
  )

  const newSession = useCallback(() => {
    // 生成中开新对话：先中止当前流，避免旧 token 写入新会话
    abortForNewSession()
    setConfig({ sessionId: crypto.randomUUID() })
    resetMessages()
  }, [abortForNewSession, setConfig, resetMessages])

  const handleSelectedToContext = useCallback(() => {
    if (!config.workspace || selectedFiles.size === 0) return
    const refs = Array.from(selectedFiles).map((f) => `@file:${f}`)
    appendSnippets(refs)
    setSelectedFiles(new Set())
  }, [config.workspace, selectedFiles, appendSnippets, setSelectedFiles])

  const handleEditorSelect = useCallback(
    (_text: string, filePath: string) => {
      appendSnippets([`@file:${filePath}`])
    },
    [appendSnippets]
  )

  const handleInsertRef = useCallback(
    (path: string) => {
      appendSnippets([`@file:${path}`])
    },
    [appendSnippets]
  )

  /** 批量插入文件/文件夹引用（拖入多个文件或文件夹时一次插入，避免逐条覆盖） */
  const handleInsertRefs = useCallback(
    (paths: string[]) => {
      if (!paths.length) return
      appendSnippets(paths.map((p) => `@file:${p}`))
    },
    [appendSnippets]
  )

  const handleFileRenamed = useCallback((oldRel: string, newRel: string) => {
    if (!newRel || newRel === oldRel) return
    const rewrite = (p: string) => {
      if (p === oldRel) return newRel
      if (p.startsWith(`${oldRel}/`)) return `${newRel}${p.slice(oldRel.length)}`
      return p
    }
    setOpenFiles((prev) => prev.map((f) => ({ ...f, path: rewrite(f.path) })))
    setSelectedFiles((prev) => {
      let changed = false
      const next = new Set<string>()
      for (const p of prev) {
        const np = rewrite(p)
        if (np !== p) changed = true
        next.add(np)
      }
      return changed ? next : prev
    })
  }, [])

  const handleFileDeleted = useCallback(
    (rel: string) => {
      const affected = (p: string) => p === rel || p.startsWith(`${rel}/`)
      const activePath = openFiles[activeFileIndex]?.path
      const removedActive = activePath ? affected(activePath) : false
      const next = openFiles.filter((f) => !affected(f.path))
      if (next.length === openFiles.length) return
      setOpenFiles(next)
      if (!next.length) {
        setActiveFileIndex(-1)
      } else if (removedActive) {
        setActiveFileIndex(Math.min(activeFileIndex, next.length - 1))
      } else if (activePath) {
        const idx = next.findIndex((f) => f.path === activePath)
        if (idx >= 0) setActiveFileIndex(idx)
      }
      setSelectedFiles((prev) => {
        const nextSel = new Set(Array.from(prev).filter((p) => !affected(p)))
        return nextSel.size === prev.size ? prev : nextSel
      })
    },
    [openFiles, activeFileIndex]
  )

  const closeLeftPanel = useCallback(() => setLeftOpen(false), [])
  const closeBrowserPanel = useCallback(() => setWorkOpen(false), [])
  const openLeftPanel = useCallback(() => setLeftOpen(true), [])
  const openModelTab = useCallback(() => setMode('model'), [])
  const openBrowserPanel = useCallback(() => setWorkOpen(true), [])
  // 「选择工作空间」按钮：直接弹文件夹选择框并设为工作区（不打开左侧资源管理器）
  const pickWorkspace = useCallback(async () => {
    const ea = window.electronAPI
    if (ea) {
      const dir = await ea.openDir()
      if (!dir) return
      const r = await ensureWorkInputDoc(dir)
      setConfig({ workspace: dir, folderWorkspace: dir, workInputPath: r.ok ? r.inputPath : '' })
      return
    }
    const inp = document.createElement('input')
    inp.type = 'file'
    inp.webkitdirectory = true
    inp.onchange = async () => {
      const files = inp.files ? Array.from(inp.files) : []
      if (!files.length) return
      const first = files[0]
      const fp = (first as File & { path?: string }).path || ''
      const fullPath = fp
        ? fp.substring(0, fp.length - first.name.length).replace(/[/\\]$/, '')
        : (first.webkitRelativePath || first.name).split('/')[0]
      if (!fullPath) return
      const r = await ensureWorkInputDoc(fullPath)
      setConfig({
        workspace: fullPath,
        folderWorkspace: fullPath,
        workspaceFiles: files.map((f) => f.webkitRelativePath || f.name),
        workInputPath: r.ok ? r.inputPath : '',
      })
    }
    inp.click()
  }, [setConfig])
  const closeActiveFile = useCallback(
    () => handleCloseFile(activeFileIndex),
    [handleCloseFile, activeFileIndex]
  )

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
            ['task', '任务'],
            ['expert', '专家'],
            ['memory', '记忆'],
            ['permission', '权限'],
            ['mcp', 'MCP'],
            ['context', '上下文'],
            ['routing', '路由'],
            ['ocr', 'OCR'],
            ['model', '模型'],
            ['database', '数据库'],
            ['finetune', '微调'],
            ['collab', '协作'],
            ['html', 'html世界'],
            ['settings', '设置'],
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
            onInsertRef={handleInsertRef}
            insertRefLabel="加入上下文"
            onFileRenamed={handleFileRenamed}
            onFileDeleted={handleFileDeleted}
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
        <div
          className="flex-1 flex flex-col overflow-hidden relative"
          style={{ display: mode === 'chat' ? 'flex' : 'none' }}
        >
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
          {/* 右上角：网页 */}
          <div className="absolute top-2 right-2 z-20 flex items-center gap-1">
            <button
              onClick={openBrowserPanel}
              className="p-2 rounded-xl transition-all hover:opacity-70"
              style={{ background: 'var(--bg-secondary)', color: 'var(--text-tertiary)' }}
            >
              <Globe size={18} />
            </button>
          </div>
          {resumeInfo && (
            <SessionRestore
              info={resumeInfo}
              onResume={handleResume}
              onDiscard={handleDiscardResume}
            />
          )}
          {!hasMessages ? (
            <div className="flex-1 flex items-center justify-center px-4">
              <div className="w-full max-w-2xl mx-auto space-y-6">
                <div className="flex items-center justify-center gap-2.5">
                  <MoeLogo size={30} />
                  <h1 className="text-xl font-semibold">欢迎回来，想从哪里开始？</h1>
                </div>
                <InputArea
                  inputText={inputText}
                  setInputText={setInputText}
                  handleSend={handleSend}
                  streaming={streaming}
                  inputRef={inputRef}
                  onInsertImages={(files) => void insertImages(files)}
                  onInsertRef={handleInsertRef}
                  onInsertRefs={handleInsertRefs}
                  imagePreviews={imageThumbs}
                  config={config}
                  setConfig={setConfig}
                  showModelPicker={showModelPicker}
                  setShowModelPicker={setShowModelPicker}
                  onOpenEnvironment={openLeftPanel}
                  onOpenSettings={openModelTab}
                  onStop={handleStop}
                  onPickWorkspace={() => void pickWorkspace()}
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
                      streaming={streaming}
                      inputRef={inputRef}
                      onInsertImages={(files) => void insertImages(files)}
                      onInsertRef={handleInsertRef}
                      onInsertRefs={handleInsertRefs}
                      imagePreviews={imageThumbs}
                      config={config}
                      setConfig={setConfig}
                      showModelPicker={showModelPicker}
                      setShowModelPicker={setShowModelPicker}
                      onOpenEnvironment={openLeftPanel}
                      onOpenSettings={openModelTab}
                      onStop={handleStop}
                      onPickWorkspace={() => void pickWorkspace()}
                    />
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
        <WorkModePage config={config} setConfig={setConfig} visible={mode === 'work'} />
        <ExpertPage config={config} visible={mode === 'task'} />
        <ExpertLibraryPage config={config} setConfig={setConfig} visible={mode === 'expert'} />
        <ModelPage config={config} setConfig={setConfig} visible={mode === 'model'} />
        <DatabasePage visible={mode === 'database'} onOpenFinetune={() => setMode('finetune')} />
        <FinetunePage visible={mode === 'finetune'} onOpenDatabase={() => setMode('database')} />
        <CollabPage config={config} visible={mode === 'collab'} />
        <HtmlWorldPage visible={mode === 'html'} config={config} />
        {(mode === 'settings' || DIRECT_SETTINGS.has(mode as SettingsTabKey)) && (
          <MemoSettingsPanel
            config={config}
            setConfig={setConfig}
            activeTab={DIRECT_SETTINGS.has(mode as SettingsTabKey) ? (mode as SettingsTabKey) : undefined}
            showTabs={mode === 'settings'}
          />
        )}
        {mode === 'chat' && workOpen && (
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
