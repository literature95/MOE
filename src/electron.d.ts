// Electron preload 注入到 window 的 API 类型声明
// 消除前端代码中所有的 (window as any).electronAPI 断言

interface WebviewNavData {
  title: string
  url: string
  canGoBack: boolean
  canGoForward: boolean
}

interface ElectronWebview {
  onParentResize(cb: () => void): () => void
  onNavigated(cb: (data: WebviewNavData) => void): () => void
  resize(rect: { x: number; y: number; width: number; height: number }): void
  close(): void
  goBack(): void
  goForward(): void
  reload(): void
}

interface ElectronAPI {
  openDir(): Promise<string>
  openExternal(url: string): void
  webview?: ElectronWebview
}

declare global {
  interface Window {
    electronAPI?: ElectronAPI
  }
}

export {}
