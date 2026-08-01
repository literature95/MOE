import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import {
  fetchFileTree,
  searchWorkspace,
  searchWorkspaceContent,
  webFetchContent,
  type TreeNode,
  type FileSearchResult,
} from '../../api'
import FileTree from '../FileTree'
import { WebPreview } from '../chat/WebPreview'
import { type AppConfig } from '../../store'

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
}: EnvironmentPanelProps) {
  const [tree, setTree] = useState<TreeNode[]>([])
  const [treeLoading, setTreeLoading] = useState(false)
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
  const [workspaceTab, setWorkspaceTab] = useState<'folder' | 'web'>(
    config.workspace?.startsWith('http://') || config.workspace?.startsWith('https://')
      ? 'web'
      : 'folder'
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
    // 仅在工作区变化时加载文件树；loadTree 未 useCallback，加入依赖会导致无限重渲染
    // eslint-disable-next-line react-hooks/exhaustive-deps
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
    const webview = window.electronAPI?.webview
    if (!webview?.onParentResize) return
    const recalc = () => {
      const rect = panelRef.current?.getBoundingClientRect()
      if (!rect) return
      webview.resize({
        x: rect.width,
        y: 0,
        width: window.innerWidth - rect.width,
        height: window.innerHeight - 60,
      })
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
        setConfig({ workspace: dir, folderWorkspace: dir })
      }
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
          closeWebview()
          setConfig({
            workspace: fullPath,
            folderWorkspace: fullPath,
            workspaceFiles: Array.from(inp.files).map((f) => f.webkitRelativePath || f.name),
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
    <div
      className="fixed inset-0 z-50"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          closeWebview()
          onClose()
        }
      }}
    >
      <div className="absolute inset-0 bg-black/20 backdrop-blur-sm" />
      <div
        className="absolute left-0 top-0 bottom-0 w-72 border-r shadow-xl transition-theme overflow-y-auto"
        style={{
          background: 'var(--bg)',
          borderColor: 'var(--border)',
          animation: 'slideInLeft 0.2s ease-out',
        }}
        onClick={(e) => e.stopPropagation()}
        ref={panelRef}
      >
        <div className="p-4 space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="font-semibold text-sm">环境</h2>
            <button
              onClick={() => {
                closeWebview()
                onClose()
              }}
              className="p-1 rounded hover:opacity-60"
              style={{ color: 'var(--text-tertiary)' }}
            >
              ✕
            </button>
          </div>

          {/* 顶部常驻 tab：随时切换文件夹 / 网页工作空间，切换不清空另一边状态 */}
          <div className="flex gap-1">
            <button
              onClick={() => switchTab('folder')}
              className={`flex-1 py-1.5 rounded-lg text-xs transition-all ${workspaceTab === 'folder' ? 'text-white' : ''}`}
              style={{
                background: workspaceTab === 'folder' ? 'var(--accent)' : 'var(--card-bg)',
                color: workspaceTab === 'folder' ? '#fff' : 'var(--text-tertiary)',
                border: workspaceTab === 'folder' ? 'none' : '1px solid var(--border)',
              }}
            >
              📁 文件夹
            </button>
            <button
              onClick={() => switchTab('web')}
              className={`flex-1 py-1.5 rounded-lg text-xs transition-all ${workspaceTab === 'web' ? 'text-white' : ''}`}
              style={{
                background: workspaceTab === 'web' ? 'var(--accent)' : 'var(--card-bg)',
                color: workspaceTab === 'web' ? '#fff' : 'var(--text-tertiary)',
                border: workspaceTab === 'web' ? 'none' : '1px solid var(--border)',
              }}
            >
              🌐 网页
            </button>
          </div>

          {/* 文件夹 tab 内容 */}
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
              <div>
                <div className="flex items-center justify-between mb-2">
                  <span
                    className="text-xs truncate flex-1"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    {config.folderWorkspace}
                  </span>
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      onClick={() => {
                        setConfig({ workspace: '', folderWorkspace: '' })
                        setTree([])
                      }}
                      className="text-xs px-1.5 py-0.5 rounded"
                      style={{ background: 'var(--bg-secondary)', color: 'var(--text-tertiary)' }}
                      title="关闭文件夹工作空间"
                    >
                      ✕
                    </button>
                    <button
                      onClick={loadTree}
                      disabled={treeLoading}
                      className="text-xs px-2 py-0.5 rounded"
                      style={{ background: 'var(--bg-secondary)', color: 'var(--text-tertiary)' }}
                    >
                      {treeLoading ? '...' : '刷新'}
                    </button>
                  </div>
                </div>
                <div className="flex gap-1 mb-2">
                  <button
                    onClick={() => setSearchMode('path')}
                    className={`flex-1 py-1 rounded-lg text-[11px] ${searchMode === 'path' ? 'text-white' : ''}`}
                    style={{
                      background: searchMode === 'path' ? 'var(--accent)' : 'var(--bg-secondary)',
                      color: searchMode === 'path' ? '#fff' : 'var(--text-tertiary)',
                    }}
                  >
                    路径
                  </button>
                  <button
                    onClick={() => setSearchMode('content')}
                    className={`flex-1 py-1 rounded-lg text-[11px] ${searchMode === 'content' ? 'text-white' : ''}`}
                    style={{
                      background:
                        searchMode === 'content' ? 'var(--accent)' : 'var(--bg-secondary)',
                      color: searchMode === 'content' ? '#fff' : 'var(--text-tertiary)',
                    }}
                  >
                    内容
                  </button>
                </div>
                <div className="mb-2">
                  <input
                    type="text"
                    placeholder={searchMode === 'path' ? '搜索文件或路径...' : '搜索文件内容...'}
                    value={fileSearch}
                    onChange={(e) => handleSearch(e.target.value)}
                    className="w-full px-2.5 py-1.5 rounded-lg border text-xs"
                    style={{
                      background: 'var(--bg)',
                      color: 'var(--text)',
                      borderColor: 'var(--border)',
                    }}
                  />
                </div>
                <div className="text-[11px] mb-2" style={{ color: 'var(--text-tertiary)' }}>
                  {searchLoading
                    ? '正在搜索...'
                    : fileSearch.trim()
                      ? `找到 ${searchResults.length} 条结果`
                      : '输入关键词即可搜索文件和路径'}
                </div>
                <div className="max-h-[50vh] overflow-y-auto">
                  {fileSearch.trim() ? (
                    <div className="space-y-1">
                      {searchResults.length === 0 ? (
                        <div className="text-xs" style={{ color: 'var(--text-tertiary)' }}>
                          没有匹配结果
                        </div>
                      ) : (
                        searchResults.map((item, idx: number) => (
                          <button
                            key={`${item.type}-${item.path}-${idx}`}
                            onClick={() => handleOpenFile(item.path)}
                            className="w-full text-left px-2 py-1.5 rounded-lg border text-xs transition-all hover:opacity-80"
                            style={{
                              background: 'var(--card-bg)',
                              borderColor: 'var(--border)',
                              color: 'var(--text)',
                            }}
                          >
                            <div className="font-medium truncate">{item.name || item.path}</div>
                            <div
                              className="text-[10px] mt-0.5"
                              style={{ color: 'var(--text-tertiary)' }}
                            >
                              {item.path}
                            </div>
                            {item.line != null && (
                              <div
                                className="text-[10px] mt-1 opacity-70"
                                style={{ color: 'var(--text-secondary)' }}
                              >
                                第 {item.line} 行: {item.content}
                              </div>
                            )}
                          </button>
                        ))
                      )}
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {recentFiles.length > 0 && (
                        <div>
                          <div
                            className="text-[11px] font-medium mb-1"
                            style={{ color: 'var(--text-tertiary)' }}
                          >
                            最近打开
                          </div>
                          <div className="space-y-1">
                            {recentFiles.map((filePath) => (
                              <button
                                key={filePath}
                                onClick={() => handleOpenFile(filePath)}
                                className="w-full text-left px-2 py-1.5 rounded-lg border text-xs transition-all hover:opacity-80"
                                style={{
                                  background: 'var(--card-bg)',
                                  borderColor: 'var(--border)',
                                  color: 'var(--text)',
                                }}
                              >
                                {filePath}
                              </button>
                            ))}
                          </div>
                        </div>
                      )}
                      <FileTree
                        tree={filterTree(tree, fileSearch)}
                        selected={selectedFiles}
                        onSelect={handleOpenFile}
                        onToggleSelect={toggleSelect}
                        wsPath={config.folderWorkspace}
                      />
                    </div>
                  )}
                </div>
                {selectedFiles.size > 0 && (
                  <button
                    onClick={onSelectedToContext}
                    className="w-full mt-2 py-1.5 rounded-lg text-xs text-white"
                    style={{ background: 'var(--accent)' }}
                  >
                    已选 {selectedFiles.size} 个 → 加入上下文
                  </button>
                )}
                <button
                  onClick={() => {
                    setConfig({ workspace: '', folderWorkspace: '' })
                    setTree([])
                  }}
                  className="w-full mt-2 py-1 rounded-lg text-xs"
                  style={{ background: 'var(--bg-secondary)', color: 'var(--text-tertiary)' }}
                >
                  更换文件夹
                </button>
              </div>
            ))}

          {/* 网页 tab 内容 */}
          {workspaceTab === 'web' &&
            (!config.webWorkspace ? (
              <div className="space-y-2">
                <div className="text-xs font-medium" style={{ color: 'var(--text-tertiary)' }}>
                  选择网页工作空间
                </div>
                <div className="flex gap-2">
                  <input
                    value={webUrlInput}
                    onChange={(e) => {
                      setWebUrlInput(e.target.value)
                      setWebError('')
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') setWebWorkspace()
                    }}
                    placeholder="输入网址或域名..."
                    className="flex-1 px-2.5 py-1.5 rounded-lg border text-xs"
                    style={{
                      background: 'var(--bg)',
                      color: 'var(--text)',
                      borderColor: 'var(--border)',
                    }}
                  />
                  <button
                    onClick={setWebWorkspace}
                    className="px-3 py-1.5 rounded-lg text-xs text-white"
                    style={{ background: 'var(--accent)' }}
                  >
                    打开网页
                  </button>
                </div>
                <div className="flex flex-wrap gap-1">
                  {[
                    'https://www.google.com',
                    'https://developer.mozilla.org',
                    'https://github.com',
                    'https://www.bing.com',
                  ].map((item) => (
                    <button
                      key={item}
                      onClick={() => {
                        setWebUrlInput(item)
                        setWebWorkspace()
                      }}
                      className="px-2 py-1 rounded-full text-[10px]"
                      style={{ background: 'var(--bg-secondary)', color: 'var(--text-tertiary)' }}
                    >
                      {item.replace('https://', '')}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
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
    </div>
  )
}
