const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('electronAPI', {
  openDir: () => ipcRenderer.invoke('dialog:openDir'),
  openExternal: (url) => ipcRenderer.invoke('shell:openExternal', url),
  webview: {
    open: (url, bounds) => ipcRenderer.invoke('webview:open', { url, bounds }),
    close: () => ipcRenderer.invoke('webview:close'),
    navigate: (url) => ipcRenderer.invoke('webview:navigate', url),
    resize: (bounds) => ipcRenderer.invoke('webview:resize', bounds),
    goBack: () => ipcRenderer.invoke('webview:goBack'),
    goForward: () => ipcRenderer.invoke('webview:goForward'),
    reload: () => ipcRenderer.invoke('webview:reload'),
    setPicker: (enabled) => ipcRenderer.invoke('webview:setPicker', enabled),
    getState: () => ipcRenderer.invoke('webview:getState'),
    onParentResize: (callback) => {
      const handler = () => callback()
      ipcRenderer.on('webview:parentResized', handler)
      return () => ipcRenderer.removeListener('webview:parentResized', handler)
    },
    onSelection: (callback) => {
      const handler = (_event, data) => callback(data)
      ipcRenderer.on('webview:selection', handler)
      return () => ipcRenderer.removeListener('webview:selection', handler)
    },
    onElement: (callback) => {
      const handler = (_event, data) => callback(data)
      ipcRenderer.on('webview:element', handler)
      return () => ipcRenderer.removeListener('webview:element', handler)
    },
    onNavigated: (callback) => {
      const handler = (_event, data) => callback(data)
      ipcRenderer.on('webview:navigated', handler)
      return () => ipcRenderer.removeListener('webview:navigated', handler)
    },
  },
})
