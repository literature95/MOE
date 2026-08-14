import React, { useEffect, useRef, useState, useCallback } from 'react'
import { ArrowLeft, ArrowRight, RotateCw, ExternalLink, X, FileText } from 'lucide-react'
import { webFetchContent } from '../../api'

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
  const [blocked, setBlocked] = useState(false)
  const [iframeLoaded, setIframeLoaded] = useState(false)
  const [textContent, setTextContent] = useState<{ title: string; content: string } | null>(null)
  const [textLoading, setTextLoading] = useState(false)
  const historyRef = useRef<string[]>(url ? [url] : [])
  const historyIndexRef = useRef(url ? 0 : -1)
  const [historyIndex, setHistoryIndex] = useState(url ? 0 : -1)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const isElectronEnv = isElectron()

  // 命令式 webview 管理
  const containerRef = useRef<HTMLDivElement>(null)
  const webviewRef = useRef<WebviewTag | null>(null)
  const initializedRef = useRef(false)
  const pendingUrlRef = useRef<string | null>(null)
  const lastNavUrlRef = useRef<string>('')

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
    // Electron：命令式导航
    if (isElectronEnv && webviewRef.current) {
      lastNavUrlRef.current = target
      try {
        webviewRef.current.loadURL(target)
      } catch (e) {
        console.error('[BrowserPanel] loadURL failed:', e)
        setLoading(false)
        setBlocked(true)
      }
    } else if (isElectronEnv) {
      // webview 还未初始化，先缓存待导航 URL
      pendingUrlRef.current = target
    }
  }, [isElectronEnv])

  const navigate = (raw: string) => {
    const normalized = normalizeUrl(raw)
    if (!normalized) return
    loadUrl(normalized, true)
  }

  // Electron: 初始化 webview（只执行一次）
  useEffect(() => {
    if (!isElectronEnv || initializedRef.current) return
    const container = containerRef.current
    if (!container) return

    initializedRef.current = true

    // 创建 webview 元素
    const webview = document.createElement('webview') as unknown as WebviewTag
    webview.id = 'moe-browser-webview'
    webview.style.display = 'block'
    webview.style.width = '100%'
    webview.style.height = '100%'
    webview.style.border = '0'
    webview.setAttribute('allowpopups', 'true')

    // 设置初始空白页，确保元素立即可用
    webview.src = 'about:blank'
    container.appendChild(webview)
    webviewRef.current = webview

    // 确保 webview 获得实际尺寸后再导航
    const rect = webview.getBoundingClientRect()
    console.log('[BrowserPanel] webview created, size:', Math.round(rect.width), 'x', Math.round(rect.height))

    // 如果有缓存的待导航 URL 或初始 URL，立即导航
    const pendingUrl = pendingUrlRef.current || currentUrl
    if (pendingUrl && pendingUrl !== 'about:blank') {
      pendingUrlRef.current = null
      lastNavUrlRef.current = pendingUrl
      try {
        webview.loadURL(pendingUrl)
        console.log('[BrowserPanel] webview navigating to:', pendingUrl)
      } catch (e) {
        console.error('[BrowserPanel] webview loadURL failed:', e)
        setLoading(false)
        setBlocked(true)
      }
    }

    // 事件监听
    const onStartLoading = () => {
      console.log('[BrowserPanel] did-start-loading')
      setLoading(true)
      if (timerRef.current) clearTimeout(timerRef.current)
      timerRef.current = setTimeout(() => {
        console.warn('[BrowserPanel] webview load timeout')
        setLoading(false)
        setIframeLoaded(true)
      }, 15000)
    }

    const onStopLoading = () => {
      console.log('[BrowserPanel] did-stop-loading')
      setLoading(false)
      setIframeLoaded(true)
      setBlocked(false)
      if (timerRef.current) {
        clearTimeout(timerRef.current)
        timerRef.current = null
      }
    }

    const onNavigate = (...args: unknown[]) => {
      const e = args[0] as { url: string; isMainFrame?: boolean }
      if (!e || !e.url) return
      const navUrl = e.url
      console.log('[BrowserPanel] did-navigate:', navUrl)
      if (navUrl === 'about:blank') return
      setAddressBar(navUrl)
      if (!historyRef.current.includes(navUrl)) {
        const idx = historyIndexRef.current
        historyRef.current = [...historyRef.current.slice(0, idx + 1), navUrl]
        const next = idx + 1
        historyIndexRef.current = next
        setHistoryIndex(next)
      }
    }

    const onFailLoad = (...args: unknown[]) => {
      const e = args[0] as { errorCode?: number; errorDescription?: string; url?: string; isMainFrame?: boolean }
      console.log('[BrowserPanel] did-fail-load:', e?.errorCode, e?.errorDescription, e?.url)
      // ERR_ABORTED(-3) 通常是因为新导航中断旧导航，应忽略
      if (e?.errorCode === -3) return
      // 主框架加载失败
      if (e?.isMainFrame !== false) {
        setLoading(false)
        setBlocked(true)
      }
    }

    const onFinishLoad = () => {
      setLoading(false)
      setIframeLoaded(true)
      setBlocked(false)
    }

    const onTitleUpdated = (...args: unknown[]) => {
      // webview 标签标题更新（可选：在标题栏显示）
      void args
    }

    webview.addEventListener('did-start-loading', onStartLoading)
    webview.addEventListener('did-stop-loading', onStopLoading)
    webview.addEventListener('did-navigate', onNavigate)
    webview.addEventListener('did-fail-load', onFailLoad)
    webview.addEventListener('did-finish-load', onFinishLoad)
    webview.addEventListener('page-title-updated', onTitleUpdated)

    return () => {
      webview.removeEventListener('did-start-loading', onStartLoading)
      webview.removeEventListener('did-stop-loading', onStopLoading)
      webview.removeEventListener('did-navigate', onNavigate)
      webview.removeEventListener('did-fail-load', onFailLoad)
      webview.removeEventListener('did-finish-load', onFinishLoad)
      webview.removeEventListener('page-title-updated', onTitleUpdated)
      if (timerRef.current) {
        clearTimeout(timerRef.current)
        timerRef.current = null
      }
      if (webviewRef.current && container.contains(webviewRef.current)) {
        container.removeChild(webviewRef.current)
      }
      webviewRef.current = null
      initializedRef.current = false
    }
  }, [isElectronEnv])

  // 父组件驱动：大模型调用 web_fetch 时 url prop 变化 → 自动导航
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
    if (isElectronEnv && webviewRef.current) {
      webviewRef.current.goBack()
    } else {
      if (historyIndex <= 0) return
      const newIdx = historyIndexRef.current - 1
      historyIndexRef.current = newIdx
      setHistoryIndex(newIdx)
      loadUrl(historyRef.current[newIdx], false)
    }
  }

  const goForward = () => {
    if (isElectronEnv && webviewRef.current) {
      webviewRef.current.goForward()
    } else {
      if (historyIndex >= historyRef.current.length - 1) return
      const newIdx = historyIndexRef.current + 1
      historyIndexRef.current = newIdx
      setHistoryIndex(newIdx)
      loadUrl(historyRef.current[newIdx], false)
    }
  }

  const reload = () => {
    if (isElectronEnv && webviewRef.current) {
      webviewRef.current.reload()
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
      className="shrink-0 border-l flex flex-col"
      style={{ width: '400px', borderColor: 'var(--border)' }}
    >
      {/* 工具栏 */}
      <div
        className="flex items-center gap-1 px-2 py-2 border-b shrink-0"
        style={{ borderColor: 'var(--border)', background: 'var(--bg-secondary)' }}
      >
        <button
          onClick={goBack}
          disabled={!canGoBack}
          className="p-1.5 rounded-lg transition-all hover:opacity-70 disabled:opacity-30"
          style={{ color: 'var(--text-secondary)' }}
          title="后退"
        >
          <ArrowLeft size={15} />
        </button>
        <button
          onClick={goForward}
          disabled={!canGoForward}
          className="p-1.5 rounded-lg transition-all hover:opacity-70 disabled:opacity-30"
          style={{ color: 'var(--text-secondary)' }}
          title="前进"
        >
          <ArrowRight size={15} />
        </button>
        <button
          onClick={reload}
          disabled={!currentUrl}
          className="p-1.5 rounded-lg transition-all hover:opacity-70 disabled:opacity-30"
          style={{ color: 'var(--text-secondary)' }}
          title="刷新"
        >
          <RotateCw size={15} />
        </button>
        <div
          className="flex-1 flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg"
          style={{ background: 'var(--bg)', border: '1px solid var(--border)' }}
        >
          <span className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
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
          className="flex items-center gap-2 px-3 py-1.5 border-b shrink-0"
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

      {/* 内容区 */}
      <div className="flex-1 min-h-0 relative" style={{ background: 'var(--bg)' }}>
        {isElectronEnv ? (
          /* Electron 模式：始终渲染 webview 容器，命令式创建 webview 标签 */
          <div ref={containerRef} className="w-full h-full border-0" />
        ) : !currentUrl ? (
          <div className="h-full flex flex-col items-center justify-center gap-2 px-4 text-center">
            <div className="text-sm" style={{ color: 'var(--text-tertiary)' }}>
              输入网址开始浏览
            </div>
            <div className="text-xs" style={{ color: 'var(--text-tertiary)' }}>
              大模型调用 web_fetch 时会自动在此打开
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
          /* 浏览器/standalone 模式：使用 iframe */
          <iframe
            src={currentUrl}
            title="browser-preview"
            className="w-full h-full border-0"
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
              大模型调用 web_fetch 时会自动在此打开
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