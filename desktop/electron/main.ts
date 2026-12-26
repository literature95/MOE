// Electron 主进程：spawn daemon 子进程（named pipe）+ watchdog 重启 + IPC handlers
// Electron 模式只走 named pipe + CBOR，不启动 HTTP server
import { app, BrowserWindow, WebContentsView, ipcMain, dialog, shell, Menu, screen } from 'electron'
import { autoUpdater } from 'electron-updater'
import path from 'path'
import os from 'os'
import fs from 'fs'
import { spawn } from 'child_process'
import { randomUUID } from 'crypto'
import { buildInjectScript } from './webview-inject'
import ipcBridge from './ipc-bridge'
import {
  ensureDaemonService,
  getBackgroundServiceStatus,
  markServiceStopping,
  stopDaemonService,
  waitForPipe,
} from './daemon-service'
import { getAutoStart, setAutoStart } from './auto-start'
import { migrateLegacyHome } from '../backend/service-state'

let webView: WebContentsView | null = null
let win: BrowserWindow | null = null

// --hidden：开机自启/后台模式，只确保后台服务就绪，不创建窗口
const HIDDEN_MODE = process.argv.includes('--hidden') || process.argv.includes('--service')

// WebContents 的 destroy() 运行时存在但 @types/electron 未声明，用断言补全
type DestroyableWebContents = Electron.WebContents & { destroy(): void }

// ===== 自动更新（electron-updater）=====
type UpdaterState =
  'idle' | 'checking' | 'available' | 'not-available' | 'downloading' | 'downloaded' | 'error'
interface UpdaterStatus {
  state: UpdaterState
  version?: string
  percent?: number
  message?: string
  manual?: boolean
}
let updateStatus: UpdaterStatus = { state: 'idle' }
let updaterConfigured = false
let availableUpdateVersion: string | undefined
let updaterManualCheck = false

function pushUpdaterStatus(status: UpdaterStatus): void {
  updateStatus = status
  if (win && !win.isDestroyed()) win.webContents.send('updater:status', status)
  console.log(
    `[updater] ${status.state}${status.version ? ` v${status.version}` : ''}${
      typeof status.percent === 'number' ? ` ${status.percent.toFixed(1)}%` : ''
    }${status.message ? ` ${status.message}` : ''}`
  )
}

async function checkForUpdates(
  manual = false
): Promise<{ ok: boolean; error?: string; version?: string }> {
  if (!app.isPackaged) {
    if (manual) pushUpdaterStatus({ state: 'error', message: '开发模式不支持自动更新' })
    return { ok: false, error: 'development build' }
  }
  updaterManualCheck = manual
  try {
    pushUpdaterStatus({ state: 'checking', manual })
    const result = await autoUpdater.checkForUpdates()
    return { ok: true, version: result?.updateInfo?.version }
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    if (manual) pushUpdaterStatus({ state: 'error', message, manual: true })
    else console.warn('[updater] check failed:', message)
    return { ok: false, error: message }
  }
}

function setupAutoUpdater(): void {
  if (updaterConfigured) return
  updaterConfigured = true
  if (!app.isPackaged) return
  try {
    autoUpdater.autoDownload = true
    autoUpdater.autoInstallOnAppQuit = true
    autoUpdater.logger = {
      info: (m?: unknown) => console.log('[updater]', m),
      warn: (m?: unknown) => console.warn('[updater]', m),
      error: (m?: unknown) => console.error('[updater]', m),
      debug: (m?: unknown) => console.debug('[updater]', m),
    }
    autoUpdater.on('checking-for-update', () => pushUpdaterStatus({ state: 'checking' }))
    autoUpdater.on('update-available', (info) => {
      availableUpdateVersion = info.version
      pushUpdaterStatus({ state: 'available', version: info.version })
    })
    autoUpdater.on('update-not-available', () => {
      availableUpdateVersion = undefined
      pushUpdaterStatus({ state: 'not-available', manual: updaterManualCheck })
    })
    autoUpdater.on('download-progress', (p) =>
      pushUpdaterStatus({
        state: 'downloading',
        version: availableUpdateVersion,
        percent: p.percent,
      })
    )
    autoUpdater.on('update-downloaded', (info) =>
      pushUpdaterStatus({ state: 'downloaded', version: info.version })
    )
    // 更新安装会替换运行中的 exe：先停掉常驻后台服务，装完新版本后由下次启动重新拉起
    ;(autoUpdater as unknown as { on: (event: string, cb: () => void) => void }).on(
      'before-quit-for-update',
      () => {
        stopDaemonService()
      }
    )
    autoUpdater.on('error', (err) => {
      const message = err?.message || String(err)
      if (updaterManualCheck) pushUpdaterStatus({ state: 'error', message, manual: true })
      else console.warn('[updater] error:', message)
    })
    // 启动后延迟检查，之后每 6 小时检查一次
    setTimeout(() => {
      void checkForUpdates(false)
    }, 8000)
    setInterval(
      () => {
        void checkForUpdates(false)
      },
      6 * 60 * 60 * 1000
    )
  } catch (e) {
    console.warn('[updater] 初始化失败:', e)
  }
}

// named pipe 路径：Windows 用 \\.\pipe\moe-agent，unix 用 /tmp/moe-agent.sock
const PIPE_PATH = process.platform === 'win32' ? '\\\\.\\pipe\\moe-agent' : '/tmp/moe-agent.sock'

// 生产态：daemon 与 skills 位于 asar 之外（见 electron-builder.yml 的 asarUnpack/extraResources）
const RESOURCES = app.isPackaged ? process.resourcesPath : path.join(__dirname, '..', '..')

function getDaemonJsPath(): string {
  return app.isPackaged
    ? path.join(RESOURCES, 'app.asar.unpacked', 'dist', 'backend', 'daemon.js')
    : path.join(__dirname, '..', 'backend', 'daemon.js')
}

async function startDaemon(): Promise<void> {
  // 旧目录 ~/.moe-agent → ~/.moe（日志/状态文件路径在迁移后再计算）
  migrateLegacyHome()
  // 后台服务脱离桌面端生命周期：已有同构建 daemon 则复用，否则 detached 启动新进程
  const mode = await ensureDaemonService({
    daemonPath: getDaemonJsPath(),
    pipePath: PIPE_PATH,
    resourcesPath: RESOURCES,
    version: app.getVersion(),
    log: (m) => console.log(m),
  })
  console.log(`[daemon] service ${mode}`)
}

// 自定义应用菜单：MoE / 编辑(E) / 窗口(W) / 帮助(H)
function buildAppMenu(): Menu {
  const template: Electron.MenuItemConstructorOptions[] = [
    {
      label: 'MoE',
      submenu: [
        {
          label: '关于 MoE',
          click: () => {
            if (!win || win.isDestroyed()) return
            dialog.showMessageBox(win, {
              type: 'info',
              title: '关于 MoE',
              message: 'MoE',
              detail: '零框架、本地优先的桌面 AI 助手\n双通道：named pipe + CBOR / HTTP + JSON',
              buttons: ['确定'],
            })
          },
        },
        { type: 'separator' },
        { role: 'quit', label: '退出', accelerator: 'CmdOrCtrl+Q' },
      ],
    },
    {
      label: '编辑(E)',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选', accelerator: 'CmdOrCtrl+A' },
      ],
    },
    {
      label: '窗口(W)',
      submenu: [
        { role: 'minimize', label: '最小化' },
        { role: 'togglefullscreen', label: '全屏' },
        { role: 'reload', label: '重新加载' },
        { type: 'separator' },
        { role: 'close', label: '关闭' },
      ],
    },
    {
      label: '帮助(H)',
      submenu: [
        {
          label: '检查更新',
          click: () => {
            void checkForUpdates(true)
          },
        },
        { type: 'separator' },
        {
          label: '文档',
          click: () => shell.openExternal('https://github.com/literature95/MOE'),
        },
        {
          label: '报告问题',
          click: () => shell.openExternal('https://github.com/literature95/MOE/issues'),
        },
        { type: 'separator' },
        {
          label: '关于',
          click: () => {
            if (!win || win.isDestroyed()) return
            dialog.showMessageBox(win, {
              type: 'info',
              title: '关于 MoE',
              message: 'MoE',
              detail: '零框架、本地优先的桌面 AI 助手',
              buttons: ['确定'],
            })
          },
        },
      ],
    },
  ]
  return Menu.buildFromTemplate(template)
}

// 自定义顶栏菜单弹出：前端 TitleBar 按钮点击 → 主进程在按钮下方弹出原生子菜单
// 复用 application menu 的子菜单（accelerators 仍由 application menu 提供，菜单栏因 titleBarStyle:hidden 不可见）
// 坐标：用 screen.getCursorScreenPoint()（DIP 屏幕坐标）+ 前端算的视口偏移，避免 getContentBounds 在 titleBarOverlay + DPI 缩放下的偏移
ipcMain.on('menu:popup', (_e, payload: { label: string; dx: number; dy: number }) => {
  if (!win || win.isDestroyed()) return
  const appMenu = Menu.getApplicationMenu()
  if (!appMenu) return
  const item = appMenu.items.find((i) => i.label === payload.label)
  if (!item || !item.submenu) return
  const cursor = screen.getCursorScreenPoint()
  item.submenu.popup({
    window: win,
    x: cursor.x + Math.round(payload.dx),
    y: cursor.y + Math.round(payload.dy),
  })
})

function createWindow(): void {
  // 隐藏菜单栏但保留应用菜单：顶栏「编辑/窗口/帮助」弹窗与 Ctrl+C / Ctrl+V / Ctrl+A 快捷键依赖它
  Menu.setApplicationMenu(buildAppMenu())
  win = new BrowserWindow({
    title: 'MoE',
    icon: path.join(RESOURCES, app.isPackaged ? 'icon.png' : 'resources/icon.png'),
    // frameless: 彻底移除系统边框、菜单栏、分隔线；前端用 -webkit-app-region: drag 自定义拖动区
    frame: false,
    titleBarStyle: 'hidden',
    autoHideMenuBar: true,
    // 移除 thickFrame 让窗口完全无边框
    resizable: true,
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

  win.once('ready-to-show', () => {
    win!.show()
  })

  // frameless 窗口控制 IPC
  ipcMain.on('win:minimize', () => win!.minimize())
  ipcMain.on('win:toggleMaximize', () => {
    if (win!.isMaximized()) win!.unmaximize()
    else win!.maximize()
  })
  ipcMain.on('win:close', () => win!.close())
  // 同步最大化状态给前端（用于按钮图标切换）
  win.on('maximize', () => win!.webContents.send('win:stateChange', true))
  win.on('unmaximize', () => win!.webContents.send('win:stateChange', false))

  // 诊断：转发渲染进程 console / preload 错误 / 渲染进程崩溃到主进程 stdout
  win.webContents.on('console-message', (_e, _level, message) =>
    console.log(`[renderer] ${message}`)
  )
  win.webContents.on('preload-error', (_e, p, err) => console.error(`[preload-error] ${p}:`, err))
  win.webContents.on('render-process-gone', (_e, details) =>
    console.error('[render-gone]', JSON.stringify(details))
  )

  // 右键菜单：选中文字后可复制，输入框内可剪切/粘贴/全选
  win.webContents.on('context-menu', (_e, params) => {
    const template: Electron.MenuItemConstructorOptions[] = []
    if (params.isEditable) {
      template.push(
        { role: 'cut', label: '剪切', enabled: params.editFlags.canCut },
        { role: 'copy', label: '复制', enabled: params.editFlags.canCopy },
        { role: 'paste', label: '粘贴', enabled: params.editFlags.canPaste },
        { type: 'separator' },
        { role: 'selectAll', label: '全选', enabled: params.editFlags.canSelectAll }
      )
    } else if (params.selectionText && params.selectionText.trim()) {
      template.push(
        { role: 'copy', label: '复制' },
        { type: 'separator' },
        { role: 'selectAll', label: '全选' }
      )
    }
    if (!template.length) return
    Menu.buildFromTemplate(template).popup({ window: win! })
  })

  const isDev = !app.isPackaged
  if (isDev) {
    // 开发模式：优先加载 Vite dev server（默认 5173，5173 被占用时 Vite 会切到 5174），
    // 依次尝试 5173 → 5174 → 4000 → 打包产物，确保能加载到最新前端代码
    // 注意：dev:electron 不自动启动 Vite，需先在另一终端跑 `npm run dev`
    win.loadURL('http://localhost:5173').catch(() => {
      win!.loadURL('http://localhost:5174').catch(() => {
        win!.loadURL('http://localhost:4000').catch(() => {
          win!.loadFile(path.join(__dirname, '..', 'index.html'))
        })
      })
    })
  } else {
    win.loadFile(path.join(__dirname, '..', 'index.html'))
  }

  // Forward resize events to renderer when webview is active
  win.on('resize', () => {
    if (win && webView) win.webContents.send('webview:parentResized')
  })
}

function notifyNavState(): void {
  if (!win || !webView) return
  const wc = webView.webContents
  const url = wc.getURL()
  // 权威同步：把内置浏览器【实际显示】的 URL 直接推给后端（前端回传可能滞后/丢失）。
  // 后端据此设置 web_fetch 的"当前页面"锚点，保证系统提示里锚定的就是浏览器里显示的这页。
  if (url && url !== 'about:blank') {
    ipcBridge.call('PUT', '/api/browser/current', {}, { url }).catch(() => {})
  }
  win.webContents.send('webview:navigated', {
    url,
    title: wc.getTitle(),
    canGoBack: wc.canGoBack(),
    canGoForward: wc.canGoForward(),
  })
}

function injectToolbar(): void {
  if (!webView) return
  webView.webContents.executeJavaScript(buildInjectScript()).catch(function () {})
}

// ===== API IPC handlers（前端通过 preload.api 调用）=====

interface ApiCallPayload {
  method?: string
  path?: string
  query?: Record<string, string>
  body?: unknown
}

ipcMain.handle('api:call', async (_event, payload?: ApiCallPayload) => {
  const { method, path: p, query, body } = payload || {}
  try {
    await ipcBridge.waitForReady()
    return await ipcBridge.call(method ?? '', p ?? '', query || {}, body)
  } catch (e) {
    return { status: 0, data: null, error: String((e instanceof Error && e.message) || e) }
  }
})

ipcMain.handle('api:isReady', () => ipcBridge.isReady())

ipcMain.handle('api:chatStream:start', async (_event, body: unknown) => {
  const id = randomUUID()
  try {
    await ipcBridge.waitForReady()
  } catch (e) {
    return { id, error: String((e instanceof Error && e.message) || e) }
  }
  ipcBridge.chatStreamStart(id, body as Parameters<typeof ipcBridge.chatStreamStart>[1], {
    onEvent: (evt) => {
      if (win && !win.isDestroyed())
        win.webContents.send('api:chatStream:event', { id, event: evt })
    },
    onEnd: (err) => {
      if (win && !win.isDestroyed()) win.webContents.send('api:chatStream:end', { id, error: err })
    },
    onError: (e) => {
      if (win && !win.isDestroyed())
        win.webContents.send('api:chatStream:end', {
          id,
          error: String((e instanceof Error && e.message) || e),
        })
    },
  })
  return { id, error: null }
})

ipcMain.handle('api:chatStream:cancel', (_event, id: string) => {
  ipcBridge.chatStreamCancel(id)
})

// ===== WebContentsView IPC handlers =====

ipcMain.handle(
  'webview:open',
  (_event, { url, bounds }: { url: string; bounds: Electron.Rectangle }) => {
    if (!win) return
    if (webView) {
      win.contentView.removeChildView(webView)
      ;(webView.webContents as DestroyableWebContents).destroy()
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

    // 拦截所有新窗口请求（target=_blank / window.open）：阻止弹独立系统窗口，
    // 改为在当前面板内 loadURL 打开（进入历史，可返回），保持"面板内 + 可返回"语义
    webView.webContents.setWindowOpenHandler(({ url: targetUrl }) => {
      if (webView && targetUrl && /^https?:\/\//i.test(targetUrl)) {
        setImmediate(() => {
          if (webView && !webView.webContents.isDestroyed()) {
            webView.webContents.loadURL(targetUrl)
          }
        })
      }
      return { action: 'deny' }
    })

    // 当前内置浏览器页面截图保存路径（后端 screenshot_current 工具读取）
    const CURRENT_SHOT_PATH = path.join(os.tmpdir(), 'moe-browser-current.png')
    // 当前内置浏览器页面渲染后 DOM 文本快照路径（后端 web_fetch 读渲染后 DOM 用）
    const CURRENT_DOM_PATH = path.join(os.tmpdir(), 'moe-browser-current.json')

    // 渲染稳定后抓当前页：事件驱动 + 单一可配置延时 + 防抖，避免慢页面抓空/连续导航重复抓
    const RENDER_SETTLE_MS = Math.max(0, Number(process.env.MOE_RENDER_SETTLE_MS) || 1200)
    let captureTimer: ReturnType<typeof setTimeout> | null = null
    const captureCurrentPage = () => {
      if (captureTimer) clearTimeout(captureTimer)
      captureTimer = setTimeout(() => {
        captureTimer = null
        if (!webView || webView.webContents.isDestroyed()) return
        webView.webContents
          .capturePage()
          .then((img) => {
            try {
              fs.writeFileSync(CURRENT_SHOT_PATH, img.toPNG())
            } catch (e) {
              console.error('[main] save current shot failed:', e)
            }
          })
          .catch((e) => console.error('[main] capturePage failed:', e))
        webView.webContents
          .executeJavaScript(
            '(function(){try{return document.body?document.body.innerText:""}catch(e){return ""}})()',
            true
          )
          .then((text) => {
            try {
              fs.writeFileSync(
                CURRENT_DOM_PATH,
                JSON.stringify({
                  url: webView!.webContents.getURL(),
                  title: webView!.webContents.getTitle(),
                  body: String(text || ''),
                })
              )
            } catch (e) {
              console.error('[main] extract current DOM failed:', e)
            }
          })
          .catch((e) => console.error('[main] extract current DOM failed:', e))
      }, RENDER_SETTLE_MS)
    }

    webView.webContents.on('did-finish-load', () => {
      injectToolbar()
      notifyNavState()
      captureCurrentPage()
    })
    webView.webContents.on('did-navigate', () => {
      notifyNavState()
      captureCurrentPage()
    })
    webView.webContents.on('did-navigate-in-page', notifyNavState)
    webView.webContents.on('page-title-updated', notifyNavState)

    webView.webContents.on('ipc-message', (_e: unknown, channel: string, data: unknown) => {
      if (!win) return
      if (channel === 'webview:selection' || channel === 'selection') {
        win.webContents.send('webview:selection', data)
      } else if (channel === 'webview:element') {
        win.webContents.send('webview:element', data)
      }
    })
  }
)

ipcMain.handle('webview:navigate', (_event, url: string) => {
  if (webView && url) webView.webContents.loadURL(url)
})

ipcMain.handle('webview:setPicker', (_event, enabled: boolean) => {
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
  if (webView && win && !win.isDestroyed()) {
    try {
      win.contentView.removeChildView(webView)
    } catch (_e) {
      /* 忽略 */
    }
  }
  if (webView && !webView.webContents.isDestroyed()) {
    try {
      ;(webView.webContents as DestroyableWebContents).destroy()
    } catch (_e) {
      /* 忽略 */
    }
  }
  webView = null
})

ipcMain.handle('webview:resize', (_event, bounds: Electron.Rectangle) => {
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

ipcMain.handle('webview:setZoom', (_event, factor: number) => {
  if (webView && typeof factor === 'number' && factor > 0) {
    webView.webContents.setZoomFactor(factor)
  }
})

// 拖拽面板宽度时隐藏视图：原生层 WebContentsView 会拦截鼠标事件，
// 拖拽期间隐藏让事件穿透到 DOM，mousemove/mouseup 才能正常触发
ipcMain.handle('webview:setVisible', (_event, visible: boolean) => {
  if (webView) webView.setVisible(visible)
})

// 页面内 Ctrl+滚轮缩放：webview-preload 捕获 wheel 转发至此，
// 走 webContents.setZoomFactor（页面级缩放），并回传 renderer 同步 UI 显示
const ZOOM_MIN = 0.25
const ZOOM_MAX = 3.0
const ZOOM_STEP = 0.1
ipcMain.on('webview:wheel-zoom', (_event, deltaY: unknown) => {
  if (!webView || webView.webContents.isDestroyed()) return
  const dy = typeof deltaY === 'number' ? deltaY : 0
  if (dy === 0) return
  const cur = webView.webContents.getZoomFactor() || 1
  const next = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, cur + (dy < 0 ? ZOOM_STEP : -ZOOM_STEP)))
  webView.webContents.setZoomFactor(next)
  if (win && !win.isDestroyed()) win.webContents.send('webview:zoomChanged', next)
})

// ===== 启动流程 =====

app.whenReady().then(async () => {
  try {
    // 0. 校验关键运行文件存在，缺失则显式报错（避免打包后静默白屏）
    const indexHtml = path.join(__dirname, '..', 'index.html')
    const required = [
      getDaemonJsPath(),
      indexHtml,
      path.join(__dirname, 'preload.js'),
      path.join(__dirname, 'webview-preload.js'),
    ]
    for (const f of required) {
      if (!fs.existsSync(f)) throw new Error(`缺少运行所需文件：${f}`)
    }
    // 1. 确保后台 daemon 在运行（复用常驻服务或 detached 启动）
    await startDaemon()
    // 开机自启/后台模式：不创建窗口，确认管道就绪后退出（daemon 继续常驻）
    if (HIDDEN_MODE) {
      const ready = await waitForPipe(PIPE_PATH, 8000)
      console.log(`[service] hidden mode: daemon ${ready ? 'ready' : 'not ready'}`)
      app.quit()
      return
    }
    // 2. 主进程连接 pipe（daemon 起来前会自动重连）
    ipcBridge
      .connect(PIPE_PATH)
      .catch((e: unknown) => console.error('[ipc-bridge] connect error:', e))
    // 3. 创建窗口
    createWindow()
    setupAutoUpdater()
  } catch (e) {
    const msg = `后端启动失败：\n${e instanceof Error ? e.message : String(e)}`
    if (HIDDEN_MODE) console.error('[service] hidden mode startup failed:', msg)
    else dialog.showErrorBox('启动失败', msg)
    app.quit()
  }
})

app.on('will-quit', () => {
  // 只停看门狗，不结束后台 daemon：桌面端退出后自治任务继续跑
  markServiceStopping()
  if (webView && win && !win.isDestroyed()) {
    try {
      win.contentView.removeChildView(webView)
    } catch (_e) {
      /* 退出时窗口可能已销毁，忽略 */
    }
  }
  if (webView && !webView.webContents.isDestroyed()) {
    try {
      ;(webView.webContents as DestroyableWebContents).destroy()
    } catch (_e) {
      /* 忽略 */
    }
  }
  webView = null
  ipcBridge.close()
})

// IPC handlers

// daemon 反向请求处理器：browser_* 工具 → 在主进程内置浏览器当前页执行 JS（method: BROWSER_EXEC）
ipcBridge.setCallHandler(async (method, body) => {
  if (method !== 'BROWSER_EXEC') {
    return { status: 400, data: null, error: `unknown method: ${method}` }
  }
  if (!webView || webView.webContents.isDestroyed()) {
    return { status: 400, data: null, error: '内置浏览器尚未打开页面' }
  }
  const code = (body as { code?: unknown } | undefined)?.code
  if (typeof code !== 'string' || !code.trim()) {
    return { status: 400, data: null, error: 'code (js) is required' }
  }
  try {
    const result = await webView.webContents.executeJavaScript(code, true)
    return { status: 200, data: result ?? null, error: null }
  } catch (e) {
    return { status: 500, data: null, error: String((e as Error).message || e) }
  }
})

// ===== 后台服务与开机自启 IPC =====
ipcMain.handle('autostart:get', () => getAutoStart())
ipcMain.handle('autostart:set', (_event, enabled: boolean) => setAutoStart(!!enabled))
ipcMain.handle('service:status', () => getBackgroundServiceStatus())

ipcMain.handle('dialog:openDir', async () => {
  const result = await dialog.showOpenDialog({ properties: ['openDirectory'] })
  return result.canceled ? null : result.filePaths[0]
})

// ===== 自动更新 IPC =====
ipcMain.handle('updater:check', () => checkForUpdates(true))
ipcMain.handle('updater:status', () => updateStatus)
ipcMain.handle('updater:install', () => {
  if (updateStatus.state !== 'downloaded') {
    return { ok: false, error: '尚未下载完成更新' }
  }
  try {
    stopDaemonService()
    autoUpdater.quitAndInstall()
    return { ok: true }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
})

// 从系统文件选择器选择单个文件（工作模式输入文档 / 编辑文档）
ipcMain.handle('dialog:openFile', async () => {
  const result = await dialog.showOpenDialog({ properties: ['openFile'] })
  return result.canceled ? null : result.filePaths[0]
})

// 仅允许 http/https 外链，防止 file:// 等协议被滥用
ipcMain.handle('shell:openExternal', (_event, url: string) => {
  if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
    return shell.openExternal(url)
  }
})

// 工作区文件系统操作：只允许解析工作区范围内的绝对路径，避免任意路径访问
function resolveWorkspaceTarget(wsPath: unknown, relPath: unknown): string | null {
  if (typeof wsPath !== 'string' || typeof relPath !== 'string' || !wsPath || !relPath) {
    return null
  }
  const base = path.resolve(wsPath)
  const full = path.resolve(base, relPath)
  if (full !== base && !full.startsWith(base + path.sep)) return null
  return full
}

// 在系统文件资源管理器中显示（选中）工作区内的文件/文件夹
ipcMain.handle('shell:revealInFolder', (_event, wsPath: string, relPath: string) => {
  const full = resolveWorkspaceTarget(wsPath, relPath)
  if (!full || !fs.existsSync(full)) return false
  shell.showItemInFolder(full)
  return true
})

// 用系统默认程序打开工作区内的文件/文件夹
ipcMain.handle('shell:openPath', async (_event, wsPath: string, relPath: string) => {
  const full = resolveWorkspaceTarget(wsPath, relPath)
  if (!full || !fs.existsSync(full)) return { ok: false, error: '文件不存在' }
  const err = await shell.openPath(full)
  return { ok: !err, error: err || '' }
})

// 在系统终端中打开文件所在目录
ipcMain.handle('shell:openTerminal', (_event, wsPath: string, relPath: string) => {
  const full = resolveWorkspaceTarget(wsPath, relPath)
  if (!full || !fs.existsSync(full)) return { ok: false, error: '路径不存在' }
  let dir = full
  try {
    if (!fs.statSync(full).isDirectory()) dir = path.dirname(full)
  } catch (_e) {
    return { ok: false, error: '路径不存在' }
  }
  try {
    if (process.platform === 'win32') {
      const psDir = dir.replace(/'/g, "''")
      spawn(
        'powershell.exe',
        ['-NoExit', '-NoLogo', '-Command', `Set-Location -LiteralPath '${psDir}'`],
        { cwd: dir, detached: true, stdio: 'ignore', windowsHide: false }
      ).unref()
    } else if (process.platform === 'darwin') {
      spawn('open', ['-a', 'Terminal', dir], { detached: true, stdio: 'ignore' }).unref()
    } else {
      spawn('x-terminal-emulator', [], { cwd: dir, detached: true, stdio: 'ignore' }).unref()
    }
    return { ok: true, error: '' }
  } catch (e) {
    return { ok: false, error: String((e as Error).message || e) }
  }
})
