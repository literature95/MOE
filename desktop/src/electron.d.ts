// Electron preload 注入到 window 的 API 类型声明
// 消除前端代码中所有的 (window as any).electronAPI 断言

declare global {
  interface Window {
    electronAPI?: ElectronAPI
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
  open(url: string, bounds: WebviewRect): Promise<unknown>
  navigate(url: string): Promise<unknown>
  setPicker(enabled: boolean): Promise<unknown>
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
  onZoomChanged(cb: (factor: number) => void): () => void
  resize(rect: WebviewRect): Promise<unknown>
  close(): Promise<unknown>
  goBack(): Promise<unknown>
  goForward(): Promise<unknown>
  reload(): Promise<unknown>
  setZoom(factor: number): Promise<unknown>
  setVisible(visible: boolean): Promise<unknown>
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
  chatStreamStart(body: Record<string, unknown>): Promise<ChatStreamStartResult>
  chatStreamCancel(id: string): Promise<void>
  onStreamEvent(cb: (payload: StreamEventPayload) => void): () => void
  onStreamEnd(cb: (payload: StreamEndPayload) => void): () => void
}

interface ElectronMenu {
  popup(label: string, delta: { dx: number; dy: number }): void
}

type UpdaterState =
  'idle' | 'checking' | 'available' | 'not-available' | 'downloading' | 'downloaded' | 'error'

interface UpdaterStatus {
  state: UpdaterState
  version?: string
  percent?: number
  message?: string
  manual?: boolean
}

interface ElectronUpdater {
  check(): Promise<{ ok: boolean; error?: string; version?: string }>
  status(): Promise<UpdaterStatus>
  install(): Promise<{ ok: boolean; error?: string }>
  onStatus(cb: (status: UpdaterStatus) => void): () => void
}

interface ElectronWindowControls {
  minimize(): void
  toggleMaximize(): void
  close(): void
  onStateChange(cb: (isMaximized: boolean) => void): () => void
}

interface AutoStartResult {
  ok: boolean
  enabled: boolean
  supported: boolean
  detail?: string
  error?: string
}

interface ElectronAutoStart {
  get(): Promise<AutoStartResult>
  set(enabled: boolean): Promise<AutoStartResult>
}

interface BackgroundServiceStatus {
  running: boolean
  pid?: number
  mode?: string
  port?: number
  startedAt?: string
}

interface ElectronService {
  status(): Promise<BackgroundServiceStatus>
}

interface ElectronConstants {
  ZOOM_MIN: number
  ZOOM_MAX: number
  ZOOM_STEP: number
  DEFAULT_ZOOM: number
}

interface ElectronAPI {
  openDir(): Promise<string>
  openFile(): Promise<string | null>
  getPathForFile?(file: File): string
  openExternal(url: string): void
  revealInFolder?(wsPath: string, relPath: string): Promise<boolean>
  openPath?(wsPath: string, relPath: string): Promise<{ ok: boolean; error: string }>
  openTerminal?(wsPath: string, relPath: string): Promise<{ ok: boolean; error: string }>
  window?: ElectronWindowControls
  menu?: ElectronMenu
  updater?: ElectronUpdater
  autoStart?: ElectronAutoStart
  service?: ElectronService
  api?: ElectronApi
  webview?: ElectronWebview
  constants?: ElectronConstants
}

export {}
