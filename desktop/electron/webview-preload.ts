import { contextBridge, ipcRenderer } from 'electron'

interface SelectionPayload {
  text: string
  url: string
  title: string
}

interface ElementPayload {
  tag: string
  id: string
  classes: string[]
  selector: string
  text: string
  html: string
  url: string
  title: string
}

// 通过 contextBridge 暴露到页面主世界（contextIsolation 下直接赋 window 无效）
const bridge = {
  // 发送选中文本: { text, url, title }
  sendSelection: (payload: SelectionPayload) => ipcRenderer.send('webview:selection', payload),
  // 发送选中元素: { tag, id, classes, selector, text, html, url, title }
  sendElement: (payload: ElementPayload) => ipcRenderer.send('webview:element', payload),
}

try {
  contextBridge.exposeInMainWorld('__moeBridge', bridge)
} catch {
  // contextIsolation 关闭时的兜底
  ;(window as unknown as { __moeBridge?: typeof bridge }).__moeBridge = bridge
}

// 兼容旧版注入脚本
;(window as unknown as { __sendToAI?: (text: string, url: string) => void }).__sendToAI = (
  text: string,
  url: string
) => bridge.sendSelection({ text, url, title: '' })

// 页面内 Ctrl+滚轮缩放：preventDefault 阻止页面自身缩放，
// 统一交给主进程 setZoomFactor（页面缩放），并回传 renderer 同步 UI 显示
window.addEventListener(
  'wheel',
  (e: WheelEvent) => {
    if (!e.ctrlKey) return
    e.preventDefault()
    e.stopPropagation()
    ipcRenderer.send('webview:wheel-zoom', e.deltaY)
  },
  { capture: true, passive: false }
)
