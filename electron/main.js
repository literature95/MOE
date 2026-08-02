const { app, BrowserWindow, WebContentsView, ipcMain, dialog, shell } = require('electron')
const { spawn } = require('child_process')
const path = require('path')
const http = require('http')
const { buildInjectScript } = require('./webview-inject')

let pythonProcess = null
let webView = null
let win = null
const PORT = 8720

function checkHealth() {
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${PORT}/api/health`, (res) => {
      let data = ''
      res.on('data', (c) => (data += c))
      res.on('end', () => resolve(data.includes('ok')))
    })
    req.on('error', () => resolve(false))
    req.setTimeout(2000, () => {
      req.destroy()
      resolve(false)
    })
  })
}

function startBackend() {
  return new Promise((resolve, reject) => {
    const backendDir = path.join(__dirname, '..', 'backend')
    pythonProcess = spawn(
      'python',
      ['-m', 'uvicorn', 'server:app', '--host', '127.0.0.1', '--port', String(PORT)],
      {
        cwd: backendDir,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, PYTHONUNBUFFERED: '1' },
      }
    )

    pythonProcess.stdout.on('data', (d) => console.log('[backend]', d.toString().trim()))
    pythonProcess.stderr.on('data', (d) => console.log('[backend]', d.toString().trim()))

    let attempts = 0
    const interval = setInterval(async () => {
      attempts++
      const ok = await checkHealth()
      if (ok) {
        clearInterval(interval)
        resolve()
      } else if (attempts > 30) {
        clearInterval(interval)
        reject(new Error('Backend failed to start after 15s'))
      }
    }, 500)
  })
}

function createWindow() {
  win = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 800,
    minHeight: 600,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
    show: false,
    backgroundColor: '#fafafa',
  })

  win.once('ready-to-show', () => win.show())

  const isDev = !app.isPackaged
  if (isDev) {
    // 开发模式：加载正在运行的 Vite（当前为 4000 端口），失败则回退到 5173，再回退到打包产物
    win.loadURL('http://localhost:4000').catch(() => {
      win.loadURL('http://localhost:5173').catch(() => {
        win.loadFile(path.join(__dirname, '..', 'dist', 'index.html'))
      })
    })
    win.webContents.openDevTools()
  } else {
    win.loadFile(path.join(__dirname, '..', 'dist', 'index.html'))
  }

  // Forward resize events to renderer when webview is active
  win.on('resize', () => {
    if (webView) win.webContents.send('webview:parentResized')
  })
}

function notifyNavState() {
  if (!win || !webView) return
  const wc = webView.webContents
  win.webContents.send('webview:navigated', {
    url: wc.getURL(),
    title: wc.getTitle(),
    canGoBack: wc.canGoBack(),
    canGoForward: wc.canGoForward(),
  })
}

function injectToolbar() {
  if (!webView) return
  webView.webContents.executeJavaScript(buildInjectScript()).catch(function () {})
}

// WebContentsView IPC handlers
ipcMain.handle('webview:open', (event, { url, bounds }) => {
  if (!win) return
  if (webView) {
    win.contentView.removeChildView(webView)
    webView.webContents.destroy()
  }
  webView = new WebContentsView({
    webPreferences: {
      preload: path.join(__dirname, 'webview-preload.js'),
      sandbox: true,
    },
  })
  win.contentView.addChildView(webView)
  webView.setBounds(bounds)
  webView.webContents.loadURL(url)

  webView.webContents.on('did-finish-load', () => {
    injectToolbar()
    notifyNavState()
  })
  webView.webContents.on('did-navigate', notifyNavState)
  webView.webContents.on('did-navigate-in-page', notifyNavState)
  webView.webContents.on('page-title-updated', notifyNavState)

  webView.webContents.on('ipc-message', (_e, channel, data) => {
    if (!win) return
    if (channel === 'webview:selection' || channel === 'selection') {
      win.webContents.send('webview:selection', data)
    } else if (channel === 'webview:element') {
      win.webContents.send('webview:element', data)
    }
  })
})

ipcMain.handle('webview:navigate', (_event, url) => {
  if (webView && url) webView.webContents.loadURL(url)
})

ipcMain.handle('webview:setPicker', (_event, enabled) => {
  if (!webView) return
  webView.webContents
    .executeJavaScript(
      'window.__moeSetPicker && window.__moeSetPicker(' + (enabled ? 'true' : 'false') + ')'
    )
    .catch(function () {})
})

ipcMain.handle('webview:getState', () => {
  if (!webView) return { active: false, url: '', title: '', canGoBack: false, canGoForward: false }
  const wc = webView.webContents
  return {
    active: true,
    url: wc.getURL(),
    title: wc.getTitle(),
    canGoBack: wc.canGoBack(),
    canGoForward: wc.canGoForward(),
  }
})

ipcMain.handle('webview:close', () => {
  if (webView && win) {
    win.contentView.removeChildView(webView)
    webView.webContents.destroy()
    webView = null
  }
})

ipcMain.handle('webview:resize', (_event, bounds) => {
  if (webView) webView.setBounds(bounds)
})

ipcMain.handle('webview:goBack', () => {
  if (webView && webView.webContents.canGoBack()) webView.webContents.goBack()
})

ipcMain.handle('webview:goForward', () => {
  if (webView && webView.webContents.canGoForward()) webView.webContents.goForward()
})

ipcMain.handle('webview:reload', () => {
  if (webView) webView.webContents.reload()
})

app.whenReady().then(async () => {
  try {
    // 若已有后端在 8720 上健康运行（如开发时手动启动的），复用它，不再重复启动
    const alreadyRunning = await checkHealth()
    if (alreadyRunning) {
      console.log('Backend already running on', PORT, '- reusing it')
    } else {
      console.log('Starting Python backend...')
      await startBackend()
      console.log('Backend ready')
    }
    createWindow()
  } catch (e) {
    dialog.showErrorBox(
      '启动失败',
      `Python 后端未能启动：\n${e.message}\n\n` +
        `请确保已安装依赖：\ncd backend && pip install -r requirements.txt\n\n` +
        `或手动启动：\ncd backend && python -m uvicorn server:app --host 127.0.0.1 --port ${PORT}`
    )
    app.quit()
  }
})

app.on('will-quit', () => {
  if (webView && win) {
    win.contentView.removeChildView(webView)
    webView.webContents.destroy()
    webView = null
  }
  if (pythonProcess) {
    pythonProcess.kill()
    pythonProcess = null
  }
})

// IPC handlers
ipcMain.handle('dialog:openDir', async () => {
  const result = await dialog.showOpenDialog({ properties: ['openDirectory'] })
  return result.canceled ? null : result.filePaths[0]
})

// 仅允许 http/https 外链，防止 file:// 等协议被滥用
ipcMain.handle('shell:openExternal', (_event, url) => {
  if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
    return shell.openExternal(url)
  }
})
