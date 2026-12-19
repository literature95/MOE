import { contextBridge, ipcRenderer, webUtils } from 'electron'

// mirror electron/main.ts —— Electron 进程隔离，preload 与主进程各持一份同源常量
const ZOOM_MIN = 0.25
const ZOOM_MAX = 3.0
const ZOOM_STEP = 0.1
const DEFAULT_ZOOM = 0.5

// 流式事件订阅器：单通道汇聚，按 id 过滤交给回调
type StreamPayload = { id: string; event?: unknown; error?: string | null }

function makeStreamSubscriber(
  channel: string
): (cb: (payload: StreamPayload) => void) => () => void {
  const subs = new Set<(payload: StreamPayload) => void>()
  const handler = (_event: Electron.IpcRendererEvent, payload: StreamPayload) => {
    for (const cb of subs) {
      try {
        cb(payload)
      } catch (_e) {
        /* 忽略回调错误 */
      }
    }
  }
  ipcRenderer.on(channel, handler)
  return (cb: (payload: StreamPayload) => void) => {
    subs.add(cb)
    return () => subs.delete(cb)
  }
}

const onStreamEvent = makeStreamSubscriber('api:chatStream:event')
const onStreamEnd = makeStreamSubscriber('api:chatStream:end')

interface ChatStreamBody {
  [key: string]: unknown
}

contextBridge.exposeInMainWorld('electronAPI', {
  constants: { ZOOM_MIN, ZOOM_MAX, ZOOM_STEP, DEFAULT_ZOOM },
  openDir: () => ipcRenderer.invoke('dialog:openDir'),
  openFile: () => ipcRenderer.invoke('dialog:openFile'),
  // 取系统拖入 File 的本地绝对路径（Electron 32+ 移除了 File.path，需经 webUtils 获取）
  getPathForFile: (file: Parameters<typeof webUtils.getPathForFile>[0]) => {
    try {
      return webUtils.getPathForFile(file)
    } catch (_e) {
      return ''
    }
  },
  openExternal: (url: string) => ipcRenderer.invoke('shell:openExternal', url),
  revealInFolder: (wsPath: string, relPath: string) =>
    ipcRenderer.invoke('shell:revealInFolder', wsPath, relPath),
  openPath: (wsPath: string, relPath: string) =>
    ipcRenderer.invoke('shell:openPath', wsPath, relPath),
  openTerminal: (wsPath: string, relPath: string) =>
    ipcRenderer.invoke('shell:openTerminal', wsPath, relPath),
  // ===== 窗口控制（frameless 顶栏自定义按钮）=====
  window: {
    minimize: () => ipcRenderer.send('win:minimize'),
    toggleMaximize: () => ipcRenderer.send('win:toggleMaximize'),
    close: () => ipcRenderer.send('win:close'),
    onStateChange: (cb: (isMaximized: boolean) => void) => {
      const handler = (_e: Electron.IpcRendererEvent, isMaximized: boolean) => cb(isMaximized)
      ipcRenderer.on('win:stateChange', handler)
      return () => ipcRenderer.removeListener('win:stateChange', handler)
    },
  },
  // ===== 自定义顶栏菜单弹出 =====
  menu: {
    popup: (label: string, delta: { dx: number; dy: number }) =>
      ipcRenderer.send('menu:popup', { label, ...delta }),
  },
  // ===== 自动更新 =====
  updater: {
    check: () => ipcRenderer.invoke('updater:check'),
    status: () => ipcRenderer.invoke('updater:status'),
    install: () => ipcRenderer.invoke('updater:install'),
    onStatus: (cb: (status: unknown) => void) => {
      const handler = (_e: Electron.IpcRendererEvent, status: unknown) => cb(status)
      ipcRenderer.on('updater:status', handler)
      return () => ipcRenderer.removeListener('updater:status', handler)
    },
  },
  // ===== 开机自启与后台服务 =====
  autoStart: {
    get: () => ipcRenderer.invoke('autostart:get'),
    set: (enabled: boolean) => ipcRenderer.invoke('autostart:set', enabled),
  },
  service: {
    status: () => ipcRenderer.invoke('service:status'),
  },
  // ===== 双通道 API 命名空间 =====
  api: {
    isReady: () => ipcRenderer.invoke('api:isReady'),
    call: (method: string, path: string, query: Record<string, string>, body: unknown) =>
      ipcRenderer.invoke('api:call', { method, path, query, body }),
    chatStreamStart: (body: ChatStreamBody) => ipcRenderer.invoke('api:chatStream:start', body),
    chatStreamCancel: (id: string) => ipcRenderer.invoke('api:chatStream:cancel', id),
    onStreamEvent,
    onStreamEnd,
  },
  webview: {
    open: (url: string, bounds: Electron.Rectangle) =>
      ipcRenderer.invoke('webview:open', { url, bounds }),
    close: () => ipcRenderer.invoke('webview:close'),
    navigate: (url: string) => ipcRenderer.invoke('webview:navigate', url),
    resize: (bounds: Electron.Rectangle) => ipcRenderer.invoke('webview:resize', bounds),
    goBack: () => ipcRenderer.invoke('webview:goBack'),
    goForward: () => ipcRenderer.invoke('webview:goForward'),
    reload: () => ipcRenderer.invoke('webview:reload'),
    setZoom: (factor: number) => ipcRenderer.invoke('webview:setZoom', factor),
    setVisible: (visible: boolean) => ipcRenderer.invoke('webview:setVisible', visible),
    onZoomChanged: (callback: (factor: number) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, factor: number) => callback(factor)
      ipcRenderer.on('webview:zoomChanged', handler)
      return () => ipcRenderer.removeListener('webview:zoomChanged', handler)
    },
    setPicker: (enabled: boolean) => ipcRenderer.invoke('webview:setPicker', enabled),
    getState: () => ipcRenderer.invoke('webview:getState'),
    onParentResize: (callback: () => void) => {
      const handler = () => callback()
      ipcRenderer.on('webview:parentResized', handler)
      return () => ipcRenderer.removeListener('webview:parentResized', handler)
    },
    onSelection: (callback: (data: unknown) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, data: unknown) => callback(data)
      ipcRenderer.on('webview:selection', handler)
      return () => ipcRenderer.removeListener('webview:selection', handler)
    },
    onElement: (callback: (data: unknown) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, data: unknown) => callback(data)
      ipcRenderer.on('webview:element', handler)
      return () => ipcRenderer.removeListener('webview:element', handler)
    },
    onNavigated: (callback: (data: unknown) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, data: unknown) => callback(data)
      ipcRenderer.on('webview:navigated', handler)
      return () => ipcRenderer.removeListener('webview:navigated', handler)
    },
  },
})
