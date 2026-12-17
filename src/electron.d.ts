// Electron preload 注入到 window 的 API 类型声明
// 消除前端代码中所有的 (window as any).electronAPI 断言

declare global {
  interface Window {
    electronAPI?: ElectronAPI
  }

  // Electron <webview> 标签类型（渲染进程中的 Chromium 浏览器实例）
  interface WebviewTag extends HTMLElement {
    src: string
    loadURL(url: string): void
    getURL(): string
    goBack(): void
    goForward(): void
    reload(): void
    canGoBack(): boolean
    canGoForward(): boolean
    setZoomFactor(factor: number): void
    getZoomFactor(callback: (factor: number) => void): void
    setUserAgent(userAgent: string): void
    getUserAgent(): string
    addEventListener(type: string, listener: (...args: unknown[]) => void): void
    removeEventListener(type: string, listener: (...args: unknown[]) => void): void
  }

  // webview 导航事件
  interface NavigationEvent extends Event {
    url: string
  }
}

interface WebviewNavData {
  title: string
  url: string
  canGoBack: boolean
  canGoForward: boolean
}

interface WebviewRect {
  x: number
  y: number
  width: number
  height: number
}

interface ElectronWebview {
  open(url: string, bounds: WebviewRect): Promise<void>
  navigate(url: string): void
  setPicker(enabled: boolean): void
  getState(): Promise<{
    active: boolean
    url: string
    title: string
    canGoBack: boolean
    canGoForward: boolean
  }>
  onParentResize(cb: () => void): () => void
  onNavigated(cb: (data: WebviewNavData) => void): () => void
  onSelection(cb: (data: unknown) => void): () => void
  onElement(cb: (data: unknown) => void): () => void
  resize(rect: WebviewRect): void
  close(): void
  // 拖拽面板宽度时临时隐藏原生 WebContentsView，避免它拦截鼠标事件
  setVisible(visible: boolean): void
  goBack(): void
  goForward(): void
  reload(): void
  setZoom(factor: number): void
  // 页面内 Ctrl+滚轮缩放后由主进程回传最新缩放系数（同步 UI 显示）
  onZoomChanged(cb: (factor: number) => void): () => void
}

// ===== 双通道 API 命名空间（named pipe + CBOR，Electron 模式）=====

interface IpcCallResult {
  status: number
  data: unknown
  error: string | null
}

interface ChatStreamStartResult {
  id: string
  error: string | null
}

interface StreamEventPayload {
  id: string
  event: import('./api').ChatStreamEvent
}

interface StreamEndPayload {
  id: string
  error: string | null
}

interface ElectronApi {
  isReady(): Promise<boolean>
  call(
    method: string,
    path: string,
    query: Record<string, string>,
    body: unknown
  ): Promise<IpcCallResult>
  chatStreamStart(body: {
    message: string
    session_id: string
    config: Record<string, unknown>
  }): Promise<ChatStreamStartResult>
  chatStreamCancel(id: string): Promise<void>
  onStreamEvent(cb: (payload: StreamEventPayload) => void): () => void
  onStreamEnd(cb: (payload: StreamEndPayload) => void): () => void
}

interface ElectronMenu {
  popup(label: string, delta: { dx: number; dy: number }): void
}

interface ElectronAPI {
  openDir(): Promise<string>
  openExternal(url: string): void
  menu?: ElectronMenu
  api?: ElectronApi
  webview?: ElectronWebview
}

export {}
