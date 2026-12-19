import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import { MoreHorizontal } from 'lucide-react'
import {
  fetchFileTree,
  ensureWorkInputDoc,
  searchWorkspace,
  searchWorkspaceContent,
  webFetchContent,
  type TreeNode,
  type FileSearchResult,
} from '../../api'
import FileTree from '../FileTree'
import { WebPreview } from '../chat/WebPreview'
import { type AppConfig } from '../../store'
import { useResizablePanel } from '../../hooks/useResizablePanel'
import { PANEL_MIN_WIDTH } from '../../constants'

/** 从 webkitRelativePath 列表（如 "MOE/src/index.tsx"）构建 TreeNode 树（浏览器模式 fallback） */
function buildTreeFromRelativePaths(paths: string[]): TreeNode[] {
  if (!paths.length) return []
  const root: TreeNode = { name: '', type: 'dir', children: [] }
  for (const rel of paths) {
    const parts = rel.replace(/\\/g, '/').split('/').filter(Boolean)
    if (parts.length === 0) continue
    // 跳过首个根目录名（它就是选文件夹的名字，我们把它当根展示）
    const fileParts = parts.slice(1)
    if (fileParts.length === 0) continue
    let node = root
    for (let i = 0; i < fileParts.length; i++) {
      const seg = fileParts[i]
      const isLast = i === fileParts.length - 1
      const isDir = !isLast
      let child = node.children?.find((c) => c.name === seg && c.type === (isDir ? 'dir' : 'file'))
      if (!child) {
        child = { name: seg, type: isDir ? 'dir' : 'file', ...(isDir ? { children: [] } : {}) }
        node.children = node.children || []
        node.children.push(child)
      }
      node = child
    }
  }
  return root.children || []
}

function filterTree(tree: TreeNode[], query: string): TreeNode[] {
  if (!query.trim()) return tree
  const q = query.toLowerCase()
  const result: TreeNode[] = []
  for (const node of tree) {
    const nameMatch = node.name.toLowerCase().includes(q)
    let filteredChildren: TreeNode[] | undefined
    if (node.type === 'dir' && node.children) {
      filteredChildren = filterTree(node.children, query)
    }
    if (nameMatch || (filteredChildren && filteredChildren.length > 0)) {
      result.push({ ...node, ...(filteredChildren ? { children: filteredChildren } : {}) })
    }
  }
  return result
}

export interface EnvironmentPanelProps {
  config: AppConfig
  setConfig: (c: Partial<AppConfig>) => void
  selectedFiles: Set<string>
  setSelectedFiles: Dispatch<SetStateAction<Set<string>>>
  onFileSelect: (path: string) => void
  onSelectedToContext: () => void
  webviewActive: boolean
  setWebviewActive: Dispatch<SetStateAction<boolean>>
  onClose: () => void
  appendToInput: (text: string) => void
  /** 外部（如 AI 运行产出文件）触发刷新文件树的递增计数 */
  refreshKey?: number
  /** 底部已选文件动作按钮文案（默认「加入上下文」） */
  selectedActionLabel?: string
  /** 文件右键菜单：插入引用 */
  onInsertRef?: (path: string) => void
  /** 文件右键菜单：插入引用菜单项文案 */
  insertRefLabel?: string
  /** 文件右键菜单：查看历史版本 */
  onOpenHistory?: (path: string) => void
  /** 文件右键菜单：重命名成功回调 */
  onFileRenamed?: (oldRel: string, newRel: string) => void
  /** 文件右键菜单：删除成功回调 */
  onFileDeleted?: (rel: string) => void
  /** 文件树变更（重命名/删除成功）回调 */
  onTreeChanged?: () => void
}

export function EnvironmentPanel({
  config,
  setConfig,
  selectedFiles,
  setSelectedFiles,
  onFileSelect,
  onSelectedToContext,
  webviewActive,
  setWebviewActive,
  onClose,
  appendToInput,
  refreshKey = 0,
  selectedActionLabel = '加入上下文',
  onInsertRef,
  insertRefLabel,
  onOpenHistory,
  onFileRenamed,
  onFileDeleted,
  onTreeChanged,
}: EnvironmentPanelProps) {
  const [tree, setTree] = useState<TreeNode[]>([])
  const [treeLoading, setTreeLoading] = useState(false)
  const [treeError, setTreeError] = useState('')
  const [menuOpen, setMenuOpen] = useState(false)
  const [collapseKey, setCollapseKey] = useState(0)
  const menuRef = useRef<HTMLDivElement>(null)
  const [fileSearch, setFileSearch] = useState('')
  const [searchMode, setSearchMode] = useState<'path' | 'content'>('path')
  const [searchResults, setSearchResults] = useState<FileSearchResult[]>([])
  const [searchLoading, setSearchLoading] = useState(false)
  const [recentFiles, setRecentFiles] = useState<string[]>([])
  const [webUrlInput, setWebUrlInput] = useState('')
  const [webHistory, setWebHistory] = useState<string[]>([])
  const [webResult, setWebResult] = useState<{ title: string; content: string } | null>(null)
  const [, setWebError] = useState('')
  const [webLoading, setWebLoading] = useState(false)
  const [webPageState, setWebPageState] = useState<{
    title: string
    url: string
    canGoBack: boolean
    canGoForward: boolean
  } | null>(null)
  const [workspaceTab, setWorkspaceTab] = useState<'folder' | 'web'>('folder')
  const panelRef = useRef<HTMLDivElement>(null)
  const cleanupRef = useRef<(() => void) | null>(null)
  const webviewOpenedRef = useRef(false)

  // 可拖拽宽度：右侧拖拽手柄自由调节面板宽度（不限制最大；仅保留极小下界防止面板拖消失）
  const { width: panelWidth, onResizeStart } = useResizablePanel({
    initialWidth: 200,
    minWidth: PANEL_MIN_WIDTH,
    side: 'left',
  })

  const isWeb = config.workspace?.startsWith('http://') || config.workspace?.startsWith('https://')
  const isElectron = !!window.electronAPI

  const loadTree = async () => {
    const ws = config.folderWorkspace || config.workspace
    if (!ws || isWeb) return
    // 浏览器模式：用已上传的 webkitRelativePath 列表构建树（不依赖后端路径查询）
    if (!isElectron && config.workspaceFiles?.length) {
      setTree(buildTreeFromRelativePaths(config.workspaceFiles))
      return
    }
    setTreeLoading(true)
    setTreeError('')
    try {
      const t = await fetchFileTree(ws)
      setTree(t)
    } catch (e) {
      console.error('[env] loadTree failed:', e)
      setTree([])
      setTreeError(e instanceof Error ? e.message : String(e))
    }
    setTreeLoading(false)
  }

  useEffect(() => {
    const ws = config.folderWorkspace || config.workspace
    if (!isWeb && ws) {
      void loadTree()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [config.folderWorkspace, config.workspace, config.workspaceFiles, refreshKey])

  useEffect(() => {
    if (!menuOpen) return
    const onDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [menuOpen])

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
    const webview = window.electronAPI?.webview
    if (!webview?.onParentResize) return
    const recalc = () => {
      webview.resize(getWebviewBounds())
    }
    const cleanup = webview.onParentResize(recalc)
    return cleanup
  }, [webviewActive])

  useEffect(() => {
    if (!webviewActive) return
    const webview = window.electronAPI?.webview
    if (!webview?.onNavigated) return
    const cleanup = webview.onNavigated((data) => {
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

  // 计算 Native WebContentsView 的放置区域：左侧环境面板之外的全部空间
  const getWebviewBounds = (): { x: number; y: number; width: number; height: number } => {
    const rect = panelRef.current?.getBoundingClientRect()
    const left = rect ? Math.round(rect.width) : 288 // w-72 = 288px
    return {
      x: left,
      y: 0,
      width: window.innerWidth - left,
      height: window.innerHeight - 60,
    }
  }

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
    // Native 模式（Electron）：用 WebContentsView 打开，绕过 iframe 的 X-Frame-Options/CSP 限制
    const webview = window.electronAPI?.webview
    if (webview) {
      webview.open(normalized, getWebviewBounds())
      setWebviewActive(true)
      webviewOpenedRef.current = true
    }
    // 两种模式都抓取内容（供面板展示 / 加入输入栏）
    webFetchContent(normalized)
      .then((res) => {
        if (res.error) setWebError(res.error)
        else setWebResult({ title: res.title, content: res.content })
      })
      .catch((e: unknown) => {
        setWebError(e instanceof Error ? e.message : '请求失败')
      })
      .finally(() => setWebLoading(false))
  }

  function closeWebview() {
    const webview = window.electronAPI?.webview
    if (webview) webview.close()
    if (cleanupRef.current) {
      cleanupRef.current()
      cleanupRef.current = null
    }
    setWebviewActive(false)
    webviewOpenedRef.current = false
  }

  useEffect(() => {
    if (isWeb && config.workspace && !webviewOpenedRef.current) {
      webviewOpenedRef.current = true
      openWebPage(config.workspace)
    }
    // 仅在工作区变化时触发；用 ref 防重复，openWebPage 未 useCallback，加入依赖会导致无限重渲染
    // eslint-disable-next-line react-hooks/exhaustive-deps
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
      const results =
        searchMode === 'path'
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
    const ea = window.electronAPI
    if (ea) {
      const dir = await ea.openDir()
      if (dir) {
        closeWebview()
        // 选择工作区后自动创建 input/ 与 output/ 文件夹，并绑定 input/input.md 为工作模式输入文档
        const r = await ensureWorkInputDoc(dir)
        setConfig({
          workspace: dir,
          folderWorkspace: dir,
          workInputPath: r.ok ? r.inputPath : '',
        })
      }
    } else {
      const inp = document.createElement('input')
      inp.type = 'file'
      inp.webkitdirectory = true
      inp.onchange = async () => {
        if (inp.files && inp.files.length > 0) {
          const first = inp.files[0]
          const fp = (first as File & { path?: string }).path || ''
          const fullPath = fp
            ? fp.substring(0, fp.length - first.name.length).replace(/[/\\]$/, '')
            : first.webkitRelativePath.split('/')[0]
          closeWebview()
          const r = await ensureWorkInputDoc(fullPath)
          setConfig({
            workspace: fullPath,
            folderWorkspace: fullPath,
            workspaceFiles: Array.from(inp.files).map((f) => f.webkitRelativePath || f.name),
            workInputPath: r.ok ? r.inputPath : '',
          })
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

  return (
    <div
      className="shrink-0 border-r relative flex flex-col overflow-hidden transition-theme"
      style={{
        width: panelWidth,
        background: 'var(--bg)',
        borderColor: 'var(--border)',
      }}
      ref={panelRef}
    >
      {/* 右侧拖拽手柄：拖动调节面板宽度 */}
      <div
        onMouseDown={onResizeStart}
        className="absolute right-0 top-0 bottom-0 z-30 cursor-col-resize group"
        style={{ width: '6px' }}
        title="拖动调节宽度"
      >
        <div
          className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 w-0.5 h-8 rounded-full transition-all group-hover:h-12 group-hover:w-1"
          style={{ background: 'var(--text-tertiary)', opacity: 0.3 }}
        />
      </div>
      <div className="flex flex-col h-full min-w-0 p-3 gap-2 overflow-y-auto">
        <div className="flex items-center justify-between shrink-0 relative" ref={menuRef}>
          <h2 className="font-semibold text-sm flex items-center gap-1.5">
            <span>资源管理器</span>
          </h2>
          <button
            onClick={() => setMenuOpen((v) => !v)}
            className="p-1 rounded hover:opacity-60"
            style={{ color: 'var(--text-tertiary)' }}
            title="更多操作"
          >
            <MoreHorizontal size={16} />
          </button>
          {menuOpen && (
            <div
              className="absolute right-0 top-8 z-50 min-w-[148px] py-1 rounded-lg border shadow-lg"
              style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}
            >
              <button
                onClick={() => {
                  setMenuOpen(false)
                  void loadTree()
                }}
                disabled={treeLoading}
                className="w-full px-3 py-1.5 text-left text-xs hover:bg-[var(--card-bg)] disabled:opacity-40"
                style={{ color: 'var(--text)' }}
              >
                刷新文件树
              </button>
              <button
                onClick={() => {
                  setMenuOpen(false)
                  setCollapseKey((k) => k + 1)
                }}
                className="w-full px-3 py-1.5 text-left text-xs hover:bg-[var(--card-bg)]"
                style={{ color: 'var(--text)' }}
              >
                全部折叠
              </button>
              <button
                onClick={() => {
                  setMenuOpen(false)
                  void pickFolder()
                }}
                className="w-full px-3 py-1.5 text-left text-xs hover:bg-[var(--card-bg)]"
                style={{ color: 'var(--text)' }}
              >
                更换文件夹
              </button>
              <button
                onClick={() => {
                  setMenuOpen(false)
                  setConfig({ workspace: '', folderWorkspace: '', workInputPath: '' })
                  setTree([])
                  setTreeError('')
                }}
                className="w-full px-3 py-1.5 text-left text-xs hover:bg-[var(--card-bg)]"
                style={{ color: 'var(--text)' }}
              >
                关闭工作区
              </button>
              <div className="my-1" style={{ borderTop: '1px solid var(--border)' }} />
              <button
                onClick={() => {
                  setMenuOpen(false)
                  closeWebview()
                  onClose()
                }}
                className="w-full px-3 py-1.5 text-left text-xs hover:bg-[var(--card-bg)]"
                style={{ color: 'var(--text-secondary)' }}
              >
                关闭资源管理器
              </button>
            </div>
          )}
        </div>

        {/* 文件夹内容 */}
        {workspaceTab === 'folder' &&
          (!config.folderWorkspace ? (
            <div className="space-y-2">
              <div className="text-xs font-medium" style={{ color: 'var(--text-tertiary)' }}>
                选择文件夹工作空间
              </div>
              <button
                onClick={pickFolder}
                className="w-full py-2 rounded-lg text-xs text-white"
                style={{ background: 'var(--accent)' }}
              >
                📁 打开文件夹
              </button>
            </div>
          ) : (
            <div className="flex flex-col gap-2">
              {/* 文件树 */}
              <div className="flex-1 min-h-0 overflow-y-auto">
                {treeError ? (
                  <div className="flex flex-col items-start gap-2 px-1 py-2">
                    <div className="text-xs leading-relaxed" style={{ color: 'var(--danger)' }}>
                      工作区目录不存在或无法访问：
                      <div className="font-mono break-all mt-0.5">
                        {config.folderWorkspace || config.workspace}
                      </div>
                    </div>
                    <button
                      onClick={pickFolder}
                      className="px-2 py-1 rounded-lg text-xs text-white"
                      style={{ background: 'var(--accent)' }}
                    >
                      重新选择文件夹
                    </button>
                  </div>
                ) : (
                  <FileTree
                    tree={tree}
                    selected={selectedFiles}
                    onSelect={handleOpenFile}
                    onToggleSelect={toggleSelect}
                    wsPath={config.folderWorkspace}
                    loading={treeLoading}
                    collapseKey={collapseKey}
                    refreshKey={refreshKey}
                    onInsertRef={onInsertRef}
                    insertRefLabel={insertRefLabel}
                    onOpenHistory={onOpenHistory}
                    onFileRenamed={onFileRenamed}
                    onFileDeleted={onFileDeleted}
                    onTreeChanged={() => {
                      void loadTree()
                      onTreeChanged?.()
                    }}
                  />
                )}
              </div>

              {/* 底部操作区 */}
              {selectedFiles.size > 0 && (
                <div className="flex flex-col gap-1 shrink-0">
                  <button
                    onClick={onSelectedToContext}
                    className="w-full py-1.5 rounded-lg text-xs text-white"
                    style={{ background: 'var(--accent)' }}
                  >
                    已选 {selectedFiles.size} 个 → {selectedActionLabel}
                  </button>
                </div>
              )}
            </div>
          ))}

        {/* 网页 tab 内容 */}
        {workspaceTab === 'web' &&
          (!config.webWorkspace ? null : (
            <div className="space-y-3">
              <div
                className="rounded-lg border p-2 text-[11px] space-y-1"
                style={{ background: 'var(--card-bg)', borderColor: 'var(--border)' }}
              >
                <div className="font-medium truncate">{webPageState?.title || '未加载页面'}</div>
                <div className="truncate" style={{ color: 'var(--text-tertiary)' }}>
                  {webPageState?.url || config.webWorkspace}
                </div>
                <div className="flex gap-2 text-[10px]" style={{ color: 'var(--text-tertiary)' }}>
                  <span>后退 {webPageState?.canGoBack ? '可用' : '不可用'}</span>
                  <span>前进 {webPageState?.canGoForward ? '可用' : '不可用'}</span>
                </div>
              </div>
              {window.electronAPI?.webview ? (
                <div
                  className="rounded-lg border p-3 text-[11px]"
                  style={{ background: 'var(--card-bg)', borderColor: 'var(--border)' }}
                >
                  <div className="font-medium mb-1" style={{ color: 'var(--text-secondary)' }}>
                    已在原生视图中打开
                  </div>
                  <div style={{ color: 'var(--text-tertiary)' }}>
                    网页渲染在右侧独立视图中，不受 iframe 的 X-Frame-Options / CSP 限制；
                    可后退、前进、刷新，选中内容可注入上下文。
                  </div>
                </div>
              ) : (
                <div
                  className="rounded-lg border overflow-hidden"
                  style={{ background: 'var(--card-bg)', borderColor: 'var(--border)' }}
                >
                  <div
                    className="px-2 py-1 text-[10px] font-medium"
                    style={{ background: 'var(--bg-secondary)', color: 'var(--text-tertiary)' }}
                  >
                    工作区内预览
                  </div>
                  <div className="h-64">
                    <WebPreview url={config.webWorkspace} />
                  </div>
                </div>
              )}
              <div className="flex gap-2">
                <input
                  value={webUrlInput || config.webWorkspace}
                  onChange={(e) => {
                    setWebUrlInput(e.target.value)
                    setWebError('')
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') openWebPage(webUrlInput || config.webWorkspace)
                  }}
                  className="flex-1 px-2.5 py-1.5 rounded-lg border text-xs"
                  style={{
                    background: 'var(--bg)',
                    color: 'var(--text)',
                    borderColor: 'var(--border)',
                  }}
                />
                <button
                  onClick={() => openWebPage(webUrlInput || config.webWorkspace)}
                  className="px-2.5 py-1.5 rounded-lg text-xs text-white disabled:opacity-40"
                  style={{ background: 'var(--accent)' }}
                >
                  {webLoading ? '...' : '前往'}
                </button>
              </div>
              {webHistory.length > 0 && (
                <div className="space-y-1">
                  <div
                    className="text-[10px] font-medium"
                    style={{ color: 'var(--text-tertiary)' }}
                  >
                    最近访问
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {webHistory.map((item) => (
                      <button
                        key={item}
                        onClick={() => openWebPage(item)}
                        className="px-2 py-1 rounded-full text-[10px] max-w-full truncate"
                        style={{
                          background: 'var(--bg-secondary)',
                          color: 'var(--text-tertiary)',
                        }}
                        title={item}
                      >
                        {item}
                      </button>
                    ))}
                  </div>
                </div>
              )}
              <div className="flex gap-1">
                <button
                  onClick={() => window.electronAPI?.webview?.goBack()}
                  className="flex-1 py-1.5 rounded-lg text-xs"
                  style={{ background: 'var(--bg-secondary)', color: 'var(--text-secondary)' }}
                >
                  ← 后退
                </button>
                <button
                  onClick={() => window.electronAPI?.webview?.goForward()}
                  className="flex-1 py-1.5 rounded-lg text-xs"
                  style={{ background: 'var(--bg-secondary)', color: 'var(--text-secondary)' }}
                >
                  前进 →
                </button>
                <button
                  onClick={() => window.electronAPI?.webview?.reload()}
                  className="flex-1 py-1.5 rounded-lg text-xs"
                  style={{ background: 'var(--bg-secondary)', color: 'var(--text-secondary)' }}
                >
                  ↻ 刷新
                </button>
                <button
                  onClick={() => {
                    closeWebview()
                    setConfig({ workspace: '', webWorkspace: '' })
                    setWebPageState(null)
                    setWebResult(null)
                    webviewOpenedRef.current = false
                  }}
                  className="flex-1 py-1.5 rounded-lg text-xs"
                  style={{ background: 'rgba(239,68,68,0.1)', color: 'var(--danger)' }}
                >
                  关闭
                </button>
              </div>
              {webResult && (
                <div
                  className="p-2 rounded-lg border text-xs space-y-1"
                  style={{ background: 'var(--card-bg)', borderColor: 'var(--border)' }}
                >
                  <div className="font-medium truncate">{webResult.title || '无标题'}</div>
                  <div
                    className="max-h-40 overflow-y-auto"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    {webResult.content.slice(0, 2000)}
                  </div>
                  <button
                    onClick={() => appendToInput(webResult.content)}
                    className="text-xs"
                    style={{ color: 'var(--accent)' }}
                  >
                    加入输入栏
                  </button>
                </div>
              )}
            </div>
          ))}
      </div>
    </div>
  )
}
