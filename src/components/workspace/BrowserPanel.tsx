import React, { useEffect, useRef, useState, useCallback } from 'react'
import { ArrowLeft, ArrowRight, RotateCw, ExternalLink, X, FileText } from 'lucide-react'
import { webFetchContent, setCurrentBrowserUrl } from '../../api'
import { ZOOM_MIN, ZOOM_MAX, ZOOM_STEP, DEFAULT_ZOOM } from '../../constants'

// 内置浏览器面板：地址栏输入网址 + Electron <webview> 渲染网页（被拦截时回退到后端抓取的纯文本）
// Electron 模式下使用命令式 webview.loadURL() 导航，避免 React src prop 导致的重复重建与导航冲突
// 浏览器/standalone 模式下回退到 <iframe>

export interface BrowserPanelProps {
  url: string
  onClose: () => void
  appendToInput?: (text: string) => void
}

function normalizeUrl(value: string): string {
  const trimmed = value.trim()
  if (!trimmed) return ''
  if (/^https?:\/\//i.test(trimmed) || /^mailto:/i.test(trimmed)) return trimmed
  return `https://${trimmed}`
}

function isElectron(): boolean {
  return typeof window !== 'undefined' && !!window.electronAPI
}

export function BrowserPanel({ url, onClose, appendToInput }: BrowserPanelProps) {
  const [addressBar, setAddressBar] = useState(url)
  const [currentUrl, setCurrentUrl] = useState(url)
  const [loading, setLoading] = useState(false)

  // 上报内置浏览器当前展示页面 URL 给后端（供 web_fetch 缺省抓取当前页）
  useEffect(() => {
    if (currentUrl && currentUrl !== 'about:blank') {
      setCurrentBrowserUrl(currentUrl).catch(() => {})
    }
  }, [currentUrl])
  const [blocked, setBlocked] = useState(false)
  const [iframeLoaded, setIframeLoaded] = useState(false)
  const [textContent, setTextContent] = useState<{ title: string; content: string } | null>(null)
  const [textLoading, setTextLoading] = useState(false)
  const historyRef = useRef<string[]>(url ? [url] : [])
  const historyIndexRef = useRef(url ? 0 : -1)
  const [historyIndex, setHistoryIndex] = useState(url ? 0 : -1)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const isElectronEnv = isElectron()

  // Electron WebContentsView 管理（视图由主进程创建，渲染进程仅通过 IPC 同步尺寸/导航）
  const pendingUrlRef = useRef<string | null>(null)
  const lastNavUrlRef = useRef<string>('')

  // 可拖拽宽度：左侧拖拽手柄自由调节面板宽度（不限制最大；仅保留极小下界防止面板拖消失）
  const PANEL_MIN_WIDTH = 40
  const [panelWidth, setPanelWidth] = useState(700)
  const draggingRef = useRef(false)
  const startXRef = useRef(0)
  const startWidthRef = useRef(0)

  const onResizeStart = (e: React.MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    draggingRef.current = true
    startXRef.current = e.clientX
    startWidthRef.current = panelWidth
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
    // 隐藏原生 WebContentsView：否则它拦截鼠标事件，document 上的 mousemove/mouseup 收不到
    if (isElectronEnv) window.electronAPI?.webview?.setVisible(false)
    document.addEventListener('mousemove', onResizeMove)
    document.addEventListener('mouseup', onResizeEnd)
    // 鼠标拖出窗口时 mouseup 可能丢失 → blur 兜底结束拖拽并恢复视图
    window.addEventListener('blur', onResizeEnd)
  }

  const onResizeMove = (e: MouseEvent) => {
    if (!draggingRef.current) return
    // 面板在右侧，向左拖增大宽度 → (startX - clientX)
    const delta = startXRef.current - e.clientX
    const next = Math.max(PANEL_MIN_WIDTH, startWidthRef.current + delta)
    setPanelWidth(next)
  }

  const onResizeEnd = () => {
    if (!draggingRef.current) return
    draggingRef.current = false
    document.body.style.cursor = ''
    document.body.style.userSelect = ''
    document.removeEventListener('mousemove', onResizeMove)
    document.removeEventListener('mouseup', onResizeEnd)
    window.removeEventListener('blur', onResizeEnd)
    // 恢复视图：ResizeObserver 随后把新 bounds 同步给主进程
    if (isElectronEnv) window.electronAPI?.webview?.setVisible(true)
  }

  useEffect(() => {
    return () => {
      document.removeEventListener('mousemove', onResizeMove)
      document.removeEventListener('mouseup', onResizeEnd)
    }
  }, [])

  // 网页缩放：Ctrl + 鼠标滚轮缩放网页内容
  // iframe 用 CSS zoom（Chromium 原生支持）；Electron webview 用原生 setZoomFactor
  // 优先用 preload 暴露的主进程同源常量，浏览器模式用本地兜底值
  const c = window.electronAPI?.constants
  const zoomMin = c?.ZOOM_MIN ?? ZOOM_MIN
  const zoomMax = c?.ZOOM_MAX ?? ZOOM_MAX
  const zoomStep = c?.ZOOM_STEP ?? ZOOM_STEP
  const [zoom, setZoom] = useState(c?.DEFAULT_ZOOM ?? DEFAULT_ZOOM)
  const contentRef = useRef<HTMLDivElement>(null)

  // 缩放同步到 WebContentsView（Electron 模式，走主进程 setZoomFactor）
  useEffect(() => {
    if (!isElectronEnv) return
    window.electronAPI?.webview?.setZoom(zoom)
  }, [zoom, isElectronEnv])

  // Electron 模式：页面内 Ctrl+滚轮（webview-preload 捕获 → 主进程缩放）→ 回传同步 UI 显示
  useEffect(() => {
    if (!isElectronEnv) return
    return window.electronAPI?.webview?.onZoomChanged((factor) => {
      if (typeof factor === 'number' && factor > 0) setZoom(factor)
    })
  }, [isElectronEnv])

  // 绑定 Ctrl + 滚轮监听（passive: false 才能 preventDefault 阻止浏览器默认页面缩放）
  useEffect(() => {
    const el = contentRef.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return
      e.preventDefault()
      // 向上滚(deltaY < 0)放大，向下滚(deltaY > 0)缩小
      const delta = e.deltaY < 0 ? zoomStep : -zoomStep
      setZoom((prev) => {
        const next = Math.round((prev + delta) * 100) / 100
        return Math.min(zoomMax, Math.max(zoomMin, next))
      })
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [zoomMin, zoomMax, zoomStep])

  const fetchText = async (target: string) => {
    setTextLoading(true)
    try {
      const res = await webFetchContent(target)
      setTextContent(res.error ? null : { title: res.title, content: res.content })
    } catch {
      setTextContent(null)
    } finally {
      setTextLoading(false)
    }
  }

  const loadUrl = useCallback((target: string, addHistory: boolean) => {
    setAddressBar(target)
    setCurrentUrl(target)
    setBlocked(false)
    setIframeLoaded(false)
    setTextContent(null)
    setLoading(true)
    if (timerRef.current) clearTimeout(timerRef.current)
    if (!isElectronEnv) {
      timerRef.current = setTimeout(() => {
        setIframeLoaded((done) => {
          if (!done) setBlocked(true)
          return done
        })
        setLoading(false)
      }, 4000)
    } else {
      // Electron webview 超时：防止页面加载一直转圈
      timerRef.current = setTimeout(() => {
        console.warn('[BrowserPanel] webview load timeout')
        setLoading(false)
        setIframeLoaded(true)
      }, 15000)
    }
    void fetchText(target)
    if (addHistory) {
      const idx = historyIndexRef.current
      historyRef.current = [...historyRef.current.slice(0, idx + 1), target]
      const next = idx + 1
      historyIndexRef.current = next
      setHistoryIndex(next)
    }
    // Electron：命令式导航（主进程 WebContentsView，setBounds 精确控制内部视口）
    if (isElectronEnv) {
      lastNavUrlRef.current = target
      window.electronAPI?.webview?.navigate(target)
    }
  }, [isElectronEnv])

  const navigate = (raw: string) => {
    const normalized = normalizeUrl(raw)
    if (!normalized) return
    loadUrl(normalized, true)
  }

  // Electron: 初始化主进程 WebContentsView（setBounds 精确控制内部视口，彻底解决“超大只露一角”）
  // 注意：WebContentsView 是原生层，覆盖在 React DOM 之上，故 React 侧只留空占位容器
  useEffect(() => {
    if (!isElectronEnv) return
    const content = contentRef.current
    if (!content) return

    let closed = false
    let offNav: (() => void) | null | undefined = null
    let resizeObserver: ResizeObserver | null = null

    // 内容区左侧保留 8px 给拖拽手柄（WebContentsView 从手柄右侧开始，避免把手柄盖住）
    const HANDLE_W = 8
    const computeBounds = () => {
      const r = content.getBoundingClientRect()
      return {
        x: Math.round(r.left + HANDLE_W),
        y: Math.round(r.top),
        width: Math.max(1, Math.round(r.width - HANDLE_W)),
        height: Math.max(1, Math.round(r.height)),
      }
    }

    // 延迟一帧等布局完成，确保容器有正确的最终尺寸
    const frameId = requestAnimationFrame(() => {
      if (closed) return
      const initUrl = pendingUrlRef.current || currentUrl || 'about:blank'
      pendingUrlRef.current = null
      lastNavUrlRef.current = initUrl
      // open 完成后再设初始缩放（webView 此时才存在；open 前的 setZoom 会被主进程丢弃）
      void window.electronAPI?.webview?.open(initUrl, computeBounds()).then(() => {
        if (!closed) window.electronAPI?.webview?.setZoom(zoom)
      })
      console.log('[BrowserPanel] WebContentsView opened:', initUrl, computeBounds())

      // 导航状态回传（主进程 did-navigate / page-title-updated）
      offNav = window.electronAPI?.webview?.onNavigated((data) => {
        const d = data as { url: string; title: string; canGoBack: boolean; canGoForward: boolean }
        if (closed) return
        if (d.url && d.url !== 'about:blank') setAddressBar(d.url)
        setLoading(false)
        setIframeLoaded(true)
        setBlocked(false)
      })

      // 容器尺寸变化 → 同步 WebContentsView bounds（内部视口随 setBounds 精确更新）
      resizeObserver = new ResizeObserver(() => {
        if (closed) return
        window.electronAPI?.webview?.resize(computeBounds())
      })
      resizeObserver.observe(content)
    })

    return () => {
      closed = true
      cancelAnimationFrame(frameId)
      offNav?.()
      resizeObserver?.disconnect()
      window.electronAPI?.webview?.close()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isElectronEnv])

  // 父组件驱动：大模型调用 open_browser / web_fetch 时 url prop 变化 → 自动导航
  useEffect(() => {
    if (!url) return
    const normalized = normalizeUrl(url)
    if (normalized && normalized !== currentUrl) loadUrl(normalized, true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url])

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current)
    }
  }, [])

  const goBack = () => {
    if (isElectronEnv) {
      window.electronAPI?.webview?.goBack()
    } else {
      if (historyIndex <= 0) return
      const newIdx = historyIndexRef.current - 1
      historyIndexRef.current = newIdx
      setHistoryIndex(newIdx)
      loadUrl(historyRef.current[newIdx], false)
    }
  }

  const goForward = () => {
    if (isElectronEnv) {
      window.electronAPI?.webview?.goForward()
    } else {
      if (historyIndex >= historyRef.current.length - 1) return
      const newIdx = historyIndexRef.current + 1
      historyIndexRef.current = newIdx
      setHistoryIndex(newIdx)
      loadUrl(historyRef.current[newIdx], false)
    }
  }

  const reload = () => {
    if (isElectronEnv) {
      window.electronAPI?.webview?.reload()
    } else if (currentUrl) {
      loadUrl(currentUrl, false)
    }
  }

  const openExternal = () => {
    if (!currentUrl) return
    const ea = window.electronAPI
    if (ea?.openExternal) ea.openExternal(currentUrl)
    else window.open(currentUrl, '_blank', 'noopener,noreferrer')
  }

  const onIframeLoad = () => {
    setIframeLoaded(true)
    setLoading(false)
    setBlocked(false)
    if (timerRef.current) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }

  const canGoBack = historyIndex > 0
  const canGoForward = historyIndex < historyRef.current.length - 1

  return (
    <aside
      className="shrink-0 border-l flex flex-col h-full overflow-hidden relative"
      style={{ width: `${panelWidth}px`, borderColor: 'var(--border)' }}
    >
      {/* 左侧拖拽手柄已移至内容区，避免覆盖工具栏按钮 */}
      {/* 工具栏 */}
      <div
        className="flex items-center gap-1 px-2 py-1.5 border-b shrink-0"
        style={{ borderColor: 'var(--border)', background: 'var(--bg-secondary)' }}
      >
        <button
          onClick={goBack}
          disabled={!canGoBack}
          className="p-1.5 rounded-lg transition-all hover:opacity-70 disabled:opacity-30 shrink-0"
          style={{ color: 'var(--text-secondary)' }}
          title="后退"
        >
          <ArrowLeft size={15} />
        </button>
        <button
          onClick={goForward}
          disabled={!canGoForward}
          className="p-1.5 rounded-lg transition-all hover:opacity-70 disabled:opacity-30 shrink-0"
          style={{ color: 'var(--text-secondary)' }}
          title="前进"
        >
          <ArrowRight size={15} />
        </button>
        <button
          onClick={reload}
          disabled={!currentUrl}
          className="p-1.5 rounded-lg transition-all hover:opacity-70 disabled:opacity-30 shrink-0"
          style={{ color: 'var(--text-secondary)' }}
          title="刷新"
        >
          <RotateCw size={15} />
        </button>
        <div
          className="flex-1 flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg min-w-0"
          style={{ background: 'var(--bg)', border: '1px solid var(--border)' }}
        >
          <span className="text-[11px] shrink-0" style={{ color: 'var(--text-tertiary)' }}>
            🔒
          </span>
          <input
            value={addressBar}
            onChange={(e) => setAddressBar(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') navigate(addressBar)
            }}
            placeholder="输入网址或搜索"
            className="flex-1 bg-transparent text-xs outline-none min-w-0"
            style={{ color: 'var(--text)' }}
          />
          {loading && (
            <div
              className="w-3 h-3 border rounded-full animate-spin shrink-0"
              style={{ borderColor: 'var(--accent)', borderTopColor: 'transparent' }}
            />
          )}
        </div>
        <button
          onClick={() => navigate(addressBar)}
          className="px-2.5 py-1.5 rounded-lg text-xs text-white transition-all hover:opacity-90 shrink-0"
          style={{ background: 'var(--accent)' }}
          title="前往"
        >
          前往
        </button>
        {/* 缩放控件：显示当前比例 + 点击重置；Ctrl+滚轮在内容区缩放 */}
        <button
          onClick={() => setZoom(1.0)}
          className="px-1.5 py-1.5 rounded-lg text-[11px] tabular-nums transition-all hover:opacity-70 shrink-0 min-w-[40px] text-center"
          style={{ color: 'var(--text-tertiary)', background: 'var(--bg)' }}
          title="点击重置为 100%（Ctrl+滚轮缩放）"
        >
          {Math.round(zoom * 100)}%
        </button>
        <button
          onClick={openExternal}
          disabled={!currentUrl}
          className="p-1.5 rounded-lg transition-all hover:opacity-70 disabled:opacity-30 shrink-0"
          style={{ color: 'var(--text-secondary)' }}
          title="在外部浏览器打开"
        >
          <ExternalLink size={15} />
        </button>
        <button
          onClick={onClose}
          className="p-1.5 rounded-lg transition-all hover:opacity-70 shrink-0"
          style={{ color: 'var(--text-tertiary)' }}
          title="关闭"
        >
          <X size={15} />
        </button>
      </div>

      {/* 页面标题栏 */}
      {currentUrl && (
        <div
          className="flex items-center gap-2 px-3 py-1 border-b shrink-0"
          style={{ borderColor: 'var(--border)', background: 'var(--bg)' }}
        >
          <span
            className="text-xs truncate flex-1"
            style={{ color: 'var(--text-tertiary)' }}
            title={currentUrl}
          >
            {textContent?.title || currentUrl}
          </span>
        </div>
      )}

      {/* 内容区：min-h-0 + relative 保证 iframe/webview 高度链完整 */}
      <div
        ref={contentRef}
        className="flex-1 min-h-0 relative overflow-hidden"
        style={{ background: 'var(--bg)' }}
      >
        {/* 左侧拖拽手柄：拖动调节面板宽度（仅覆盖内容区，避开工具栏按钮） */}
        <div
          onMouseDown={onResizeStart}
          className="absolute left-0 top-0 bottom-0 z-30 cursor-col-resize group"
          style={{ width: '6px' }}
          title="拖动调节宽度"
        >
          <div
            className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 w-0.5 h-8 rounded-full transition-all group-hover:h-12 group-hover:w-1"
            style={{ background: 'var(--text-tertiary)', opacity: 0.3 }}
          />
        </div>
        {isElectronEnv ? (
          /* Electron 模式：WebContentsView 由主进程绘制覆盖此区域，React 侧仅留空占位 */
          <div className="w-full h-full border-0 overflow-hidden" />
        ) : !currentUrl ? (
          <div className="h-full flex flex-col items-center justify-center gap-2 px-4 text-center">
            <div className="text-sm" style={{ color: 'var(--text-tertiary)' }}>
              输入网址开始浏览
            </div>
            <div className="text-xs" style={{ color: 'var(--text-tertiary)' }}>
              大模型调用 open_browser / web_fetch 时会自动在此打开
            </div>
          </div>
        ) : blocked ? (
          <div className="h-full flex flex-col">
            <div
              className="flex items-center gap-2 px-3 py-2 shrink-0"
              style={{ background: 'var(--bg-secondary)' }}
            >
              <FileText size={13} style={{ color: 'var(--text-tertiary)' }} />
              <span className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                网页加载失败，已切换为文本内容
              </span>
              <button
                onClick={openExternal}
                className="ml-auto text-[11px] underline"
                style={{ color: 'var(--accent)' }}
              >
                外部打开
              </button>
            </div>
            <div
              className="flex-1 overflow-y-auto p-3 text-xs space-y-2"
              style={{ color: 'var(--text-secondary)' }}
            >
              {textLoading ? (
                <div style={{ color: 'var(--text-tertiary)' }}>抓取内容中...</div>
              ) : textContent ? (
                <>
                  <div className="font-medium text-sm" style={{ color: 'var(--text)' }}>
                    {textContent.title || '(无标题)'}
                  </div>
                  <div className="whitespace-pre-wrap break-words">
                    {textContent.content}
                  </div>
                  {appendToInput && (
                    <button
                      onClick={() => appendToInput(textContent.content)}
                      className="text-[11px] mt-2"
                      style={{ color: 'var(--accent)' }}
                    >
                      加入输入栏
                    </button>
                  )}
                </>
              ) : (
                <div style={{ color: 'var(--text-tertiary)' }}>
                  无法抓取该网页内容，请尝试外部打开
                </div>
              )}
            </div>
          </div>
        ) : (
          /* 浏览器/standalone 模式：使用 iframe（display:block 消除 inline baseline 下方空白；zoom 控制 Ctrl+滚轮缩放） */
          <iframe
            src={currentUrl}
            title="browser-preview"
            className="block w-full h-full border-0"
            style={{ zoom: zoom }}
            referrerPolicy="no-referrer"
            onLoad={onIframeLoad}
          />
        )}

        {/* Electron 模式覆盖层：空状态 / 加载失败回退 */}
        {isElectronEnv && !currentUrl && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 px-4 text-center pointer-events-none">
            <div className="text-sm" style={{ color: 'var(--text-tertiary)' }}>
              输入网址开始浏览
            </div>
            <div className="text-xs" style={{ color: 'var(--text-tertiary)' }}>
              大模型调用 open_browser / web_fetch 时会自动在此打开
            </div>
          </div>
        )}
        {isElectronEnv && blocked && currentUrl && (
          <div className="absolute inset-0 flex flex-col pointer-events-auto" style={{ background: 'var(--bg)' }}>
            <div
              className="flex items-center gap-2 px-3 py-2 shrink-0"
              style={{ background: 'var(--bg-secondary)' }}
            >
              <FileText size={13} style={{ color: 'var(--text-tertiary)' }} />
              <span className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                网页加载失败，已切换为文本内容
              </span>
              <button
                onClick={openExternal}
                className="ml-auto text-[11px] underline"
                style={{ color: 'var(--accent)' }}
              >
                外部打开
              </button>
            </div>
            <div
              className="flex-1 overflow-y-auto p-3 text-xs space-y-2"
              style={{ color: 'var(--text-secondary)' }}
            >
              {textLoading ? (
                <div style={{ color: 'var(--text-tertiary)' }}>抓取内容中...</div>
              ) : textContent ? (
                <>
                  <div className="font-medium text-sm" style={{ color: 'var(--text)' }}>
                    {textContent.title || '(无标题)'}
                  </div>
                  <div className="whitespace-pre-wrap break-words">
                    {textContent.content}
                  </div>
                </>
              ) : (
                <div style={{ color: 'var(--text-tertiary)' }}>
                  无法抓取该网页内容，请尝试外部打开
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </aside>
  )
}