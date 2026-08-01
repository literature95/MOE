const { contextBridge, ipcRenderer } = require('electron')

// 通过 contextBridge 暴露到页面主世界（contextIsolation 下直接赋 window 无效）
const bridge = {
  // 发送选中文本: { text, url, title }
  sendSelection: (payload) => ipcRenderer.send('webview:selection', payload),
  // 发送选中元素: { tag, id, classes, selector, text, html, url, title }
  sendElement: (payload) => ipcRenderer.send('webview:element', payload),
}

try {
  contextBridge.exposeInMainWorld('__moeBridge', bridge)
} catch (e) {
  // contextIsolation 关闭时的兜底
  window.__moeBridge = bridge
}

// 兼容旧版注入脚本
window.__sendToAI = (text, url) => bridge.sendSelection({ text, url, title: '' })
