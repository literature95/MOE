# Desktop Rebuild & Packaging Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在保留全部功能的前提下，让 MOE Agent 能打出可运行的 Windows x64 桌面端（NSIS 安装包 + 免安装目录），并在稳定基线之上完成行为不变的中度重构，最后打 git tag。

**Architecture:** Electron 33 主进程 spawn 独立 daemon（`--pipe` + CBOR），`app.isPackaged` 作为开发/生产分支唯一依据。生产态把 daemon 与 skills 解包/外置到 asar 之外，主进程用 `process.resourcesPath` 定位；渲染层经 preload 的 `electronAPI` 走 IPC，契约不变。重构仅做等价替换：抽 hook/常量/子组件、删死代码、修类型与时序。

**Tech Stack:** TypeScript 5.5、Electron 33、electron-builder 25.1.8、React 18 + Vite 5 + Zustand 4、Node 24、npmmirror 镜像。

**设计来源**：`docs/superpowers/specs/2026-12-17-desktop-rebuild-design.md`

---

## 文件结构（锁定边界）

**新建**
- `electron-builder.yml` — 打包配置唯一来源
- `src/constants.ts` — 缩放常量与默认常量集中处
- `src/hooks/useResizablePanel.ts` — 通用面板拖拽 hook
- `src/hooks/useChatStream.ts` — 流式收发逻辑
- `src/components/setup/SetupWizard.tsx` — 4 步首向导
- `src/components/chat/PermissionDialog.tsx` — 权限弹窗
- `src/components/chat/SessionRestore.tsx` — 崩溃恢复条

**修改**
- `package.json` — 加 `electron-builder` devDep、`dist:win` 脚本
- `electron/main.ts` — 生产路径解析、图标路径、删 `webviewTag`、抓 DOM 时序
- `backend/paths.ts` — `getSkillsDir()` 支持环境变量指定资源根
- `src/App.tsx` — 抽出向导后的根组件
- `src/pages/ChatPage.tsx` — 抽出 hook/子组件 + 接入 `useResizablePanel`
- `src/components/workspace/EnvironmentPanel.tsx` — 接入 `useResizablePanel`
- `src/components/workspace/BrowserPanel.tsx` — 接入 hook + 缩放常量
- `src/electron.d.ts` — 补全 `window`/`windowControls` 类型
- `src/components/WindowChrome.tsx` — 去内联断言，用全局类型
- `README.md` — 打包章节、文件树、§10 状态
- `docs/superpowers/specs/2026-12-17-desktop-rebuild-design.md` — 更新实施状态

**删除**
- `src/components/TitleBar.tsx`

---

## 基线纪律

每个 Task 结束必须全绿（改动涉及哪层就跑哪层）：
- 前端类型：`npx tsc --noEmit -p tsconfig.json`
- 后端类型：`npx tsc --noEmit -p backend/tsconfig.json`
- electron 类型：`npx tsc --noEmit -p electron/tsconfig.json`
- lint：`npm run lint`
- 格式：`npm run format:check`（不通过则对改动文件跑 `npx prettier --write <files>`）
- 后端测试：`npm test`
- 提供商目录：`npm run check:providers`

提交用 Conventional Commits。lockfile 变更提交时 `MOE_ALLOW_LOCKFILE_CHANGE=1 git commit ...`（pre-commit 钩子当前未安装到 `.git/hooks`，但按仓库规则执行）。

---

### Task 1: 安装依赖并配置打包工具

**Files:**
- Modify: `package.json`
- Modify: `package-lock.json`（由 npm 生成）
- Create: `electron-builder.yml`

- [ ] **Step 1: 安装项目依赖**

Run: `cd /d/Documents/Desktop/MOE && npm install --no-audit --no-fund`
Expected: 生成 `node_modules/` 与 `package-lock.json`，无 ERR。若 `min-release-age` 警告可忽略（npm 11 对未知项目配置的提示）。

- [ ] **Step 2: 安装 electron-builder（精确版本，devDep）**

Run: `npm install --save-dev --save-exact electron-builder@25.1.8 --no-audit --no-fund`
Expected: `package.json` devDependencies 出现 `"electron-builder": "25.1.8"`（无 `^`）。

- [ ] **Step 3: 添加 `dist:win` 脚本**

在 `package.json` 的 `scripts` 中，紧接 `"build"` 后加入一行（`build` 行末尾的逗号保留）：

```json
    "dist:win": "npm run build && electron-builder --win --x64",
```

- [ ] **Step 4: 写 `electron-builder.yml`**

```yaml
appId: com.moe.agent
productName: MOE Agent
copyright: Copyright © 2026 MOE Agent
directories:
  output: dist-package
files:
  - dist/**
  - package.json
extraResources:
  - from: skills
    to: skills
  - from: resources/icon.png
    to: icon.png
asar: true
asarUnpack:
  - dist/backend/**
win:
  icon: resources/icon.png
  target:
    - target: nsis
      arch:
        - x64
    - target: dir
      arch:
        - x64
nsis:
  appId: com.moe.agent
  name: MOE Agent
  artifactName: MOE-Agent-Setup-${version}.${ext}
  oneClick: false
  perMachine: false
  allowToChangeInstallationDirectory: true
  createDesktopShortcut: true
  createStartMenuShortcut: true
  shortcutName: MOE Agent
```

要点：`asarUnpack` 让 daemon.js 以真实文件落在 `resources/app.asar.unpacked/dist/backend/`；`skills/` 与图标外置到 `resources/`；NSIS 非一键安装，可选安装目录。

- [ ] **Step 5: 验证配置与类型**

Run: `npx tsc --noEmit -p electron/tsconfig.json && npx tsc --noEmit -p backend/tsconfig.json && npm run check:providers`
Expected: 全绿。

- [ ] **Step 6: 提交**

```bash
git add package.json package-lock.json electron-builder.yml
MOE_ALLOW_LOCKFILE_CHANGE=1 git commit -m "build: add electron-builder config and dist:win script"
```

---

### Task 2: 生产路径适配（基线包的正确性核心）

**Files:**
- Modify: `electron/main.ts:21-35`
- Modify: `electron/main.ts:154-173`
- Modify: `backend/paths.ts:34-41`

- [ ] **Step 1: `main.ts` 顶部集中生产路径常量**

把第 21-26 行（`PIPE_PATH` 与 `getDaemonJsPath`）替换为：

```ts
// named pipe 路径：Windows 用 \\.\pipe\moe-agent，unix 用 /tmp/moe-agent.sock
const PIPE_PATH = process.platform === 'win32' ? '\\\\.\\pipe\\moe-agent' : '/tmp/moe-agent.sock'

// 生产态：daemon 与 skills 位于 asar 之外（见 electron-builder.yml 的 asarUnpack/extraResources）
const RESOURCES = app.isPackaged ? process.resourcesPath : path.join(__dirname, '..', '..')

function getDaemonJsPath(): string {
  return app.isPackaged
    ? path.join(RESOURCES, 'app.asar.unpacked', 'dist', 'backend', 'daemon.js')
    : path.join(__dirname, '..', 'backend', 'daemon.js')
}
```

- [ ] **Step 2: `startDaemon()` 传递资源根环境变量**

把第 32-35 行的 spawn 调用替换为（只改 `env` 一行）：

```ts
  const d = spawn(process.execPath, [daemonPath, '--pipe', PIPE_PATH], {
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      MOE_RESOURCES_PATH: RESOURCES,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
```

- [ ] **Step 3: 启动前校验关键文件存在**

在 `app.whenReady().then(async () => {` 的 `try {` 之后插入（原第 488 行后）：

```ts
    const required = [
      getDaemonJsPath(),
      path.join(RESOURCES, app.isPackaged ? 'app.asar' : 'dist', 'index.html'),
      path.join(__dirname, 'preload.js'),
    ]
    for (const f of required) {
      if (!fs.existsSync(f)) throw new Error(`缺少运行所需文件：${f}`)
    }
```

- [ ] **Step 4: 图标路径改为生产/开发分支**

把第 156 行：
```ts
    icon: path.join(__dirname, '..', '..', 'resources', 'icon.png'),
```
替换为：
```ts
    icon: path.join(RESOURCES, app.isPackaged ? 'icon.png' : 'resources/icon.png'),
```
注：开发态 `RESOURCES = <root>`，拼出 `<root>/resources/icon.png`，与原路径等价。

- [ ] **Step 5: 删除 `webviewTag` 死配置**

删除第 171-172 行两行（注释 + `webviewTag: true,`），保留 `webPreferences` 其余字段不变。当前实现使用 `WebContentsView`（`new WebContentsView` in `webview:open`），不再依赖 `<webview>` 标签。

- [ ] **Step 6: `backend/paths.ts` 支持资源根环境变量**

把 `getSkillsDir()`（第 39-41 行）替换为：

```ts
export function getSkillsDir(): string {
  // 打包态：主进程 spawn daemon 时传入 MOE_RESOURCES_PATH，指向 extraResources 的 resources/
  const packagedResources = process.env.MOE_RESOURCES_PATH
  if (packagedResources) return path.join(packagedResources, 'skills')
  return path.join(getProjectRoot(), 'skills')
}
```

- [ ] **Step 7: 验证（编译 + 后端测试）**

Run:
```bash
npx tsc --noEmit -p electron/tsconfig.json
npx tsc --noEmit -p backend/tsconfig.json
npm test
```
Expected: 全绿；`test.js` 532 断言、`verify-tools.js` 286 断言通过。

- [ ] **Step 8: 提交**

```bash
git add electron/main.ts backend/paths.ts
git commit -m "fix(packaging): resolve daemon/icon/skills paths in packaged app"
```

---

### Task 3: 打出可运行基线包并冒烟验证

**Files:** 无源码改动（产物输出到 `dist-package/`，已 gitignore 需确认）

- [ ] **Step 1: 确认 `dist-package` 被忽略**

Run: `grep -n "dist-package" .gitignore || printf '\n# electron-builder 产物\ndist-package/\n' >> .gitignore`

- [ ] **Step 2: 构建并打包**

Run: `npm run dist:win`
Expected: 结束输出 `building target=nsis` / `building target=dir`，`dist-package/` 下出现：
- `MOE-Agent-Setup-0.1.0.exe`
- `win-unpacked/MOE Agent.exe`
若报 electron 下载失败，设置 `ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/` 后重试。

- [ ] **Step 3: 结构校验（不启动 GUI）**

Run:
```bash
ls -la dist-package/win-unpacked/resources/
test -f "dist-package/win-unpacked/resources/app.asar.unpacked/dist/backend/daemon.js" && echo "daemon OK"
test -d "dist-package/win-unpacked/resources/skills" && echo "skills OK"
test -f "dist-package/win-unpacked/resources/icon.png" && echo "icon OK"
```
Expected: 三项均 OK；`resources/` 下有 `app.asar` 与 `app.asar.unpacked/`。

- [ ] **Step 4: 免安装版冒烟**

Run: `"./dist-package/win-unpacked/MOE Agent.exe"`
Expected（人工观察）: 窗口打开 → 首向导出现 → 完成配置 → 发一条消息有流式回复 → 打开内置浏览器能导航 → 文件树可展开。DevTools Network 无 `127.0.0.1:8720` 请求。daemon 进程存在。

- [ ] **Step 5: 记录基线**

把冒烟结果（通过/失败项、产物文件名、体积）追加到 `docs/superpowers/specs/2026-12-17-desktop-rebuild-design.md` 末尾的「实施记录」小节。若任一项失败，先修复再继续（不得带病进入重构）。

- [ ] **Step 6: 提交（仅文档/.gitignore）**

```bash
git add .gitignore docs/superpowers/specs/2026-12-17-desktop-rebuild-design.md
git commit -m "docs: record baseline package smoke test"
```

---

### Task 4: 共享常量与缩放配置

**Files:**
- Create: `src/constants.ts`
- Modify: `electron/preload.ts:1-37`（constants 定义与暴露）
- Modify: `src/electron.d.ts:115-121`
- Modify: `src/components/workspace/BrowserPanel.tsx:103-107`
- 注：`electron/main.ts` 的缩放常量保持不动（见 Step 5），本 Task 不改 main.ts

- [ ] **Step 1: 建 `src/constants.ts`**

```ts
// 前端集中常量：避免与主进程/面板之间出现漂移的魔法数字
export const ZOOM_MIN = 0.25
export const ZOOM_MAX = 3.0
export const ZOOM_STEP = 0.1
export const DEFAULT_ZOOM = 0.5
export const PANEL_MIN_WIDTH = 40
```

- [ ] **Step 2: preload 暴露缩放常量**

在 `electron/preload.ts` 的 `contextBridge.exposeInMainWorld('electronAPI', {` 内首行（`openDir` 之前）插入：

```ts
  constants: { ZOOM_MIN, ZOOM_MAX, ZOOM_STEP, DEFAULT_ZOOM },
```

并在文件顶部 import 之后加入定义（mirror `electron/main.ts` 的缩放常量；前端兜底用本地 `constants.ts`）：

```ts
// mirror electron/main.ts —— Electron 进程隔离，preload 与主进程各持一份同源常量
const ZOOM_MIN = 0.25
const ZOOM_MAX = 3.0
const ZOOM_STEP = 0.1
const DEFAULT_ZOOM = 0.5
```

- [ ] **Step 3: `electron.d.ts` 声明 `constants` 与窗口控制**

把 `ElectronAPI` 接口（第 115-121 行）替换为：

```ts
interface ElectronWindowControls {
  minimize(): void
  toggleMaximize(): void
  close(): void
  onStateChange(cb: (isMaximized: boolean) => void): () => void
}

interface ElectronConstants {
  ZOOM_MIN: number
  ZOOM_MAX: number
  ZOOM_STEP: number
  DEFAULT_ZOOM: number
}

interface ElectronAPI {
  openDir(): Promise<string>
  openExternal(url: string): void
  window?: ElectronWindowControls
  menu?: ElectronMenu
  api?: ElectronApi
  webview?: ElectronWebview
  constants?: ElectronConstants
}
```

同时删除全局 `WebviewTag` 与 `NavigationEvent` 两个接口（第 9-31 行）——代码未使用，实际是 `WebContentsView`。

- [ ] **Step 4: `BrowserPanel.tsx` 用常量替换本地定义**

把第 103-107 行：
```ts
  // iframe 用 CSS zoom（Chromium 原生支持）；Electron webview 用原生 setZoomFactor
  const ZOOM_MIN = 0.25
  const ZOOM_MAX = 3.0
  const ZOOM_STEP = 0.1
  const [zoom, setZoom] = useState(0.5)
```
替换为：
```ts
  // iframe 用 CSS zoom（Chromium 原生支持）；Electron webview 用原生 setZoomFactor
  const c = window.electronAPI?.constants
  const zoomMin = c?.ZOOM_MIN ?? ZOOM_MIN
  const zoomMax = c?.ZOOM_MAX ?? ZOOM_MAX
  const zoomStep = c?.ZOOM_STEP ?? ZOOM_STEP
  const [zoom, setZoom] = useState(c?.DEFAULT_ZOOM ?? DEFAULT_ZOOM)
```

并在 `src/components/workspace/BrowserPanel.tsx` 顶部 import 区加入：
```ts
import { ZOOM_MIN, ZOOM_MAX, ZOOM_STEP, DEFAULT_ZOOM } from '../../constants'
```

把第 132-136 行的缩放计算中的 `ZOOM_STEP` / `ZOOM_MAX` / `ZOOM_MIN` 分别改为 `zoomStep` / `zoomMax` / `zoomMin`（仅该 useCallback 内的引用；其他 `setZoom(1.0)` 等保持不变）。

- [ ] **Step 5: 确认缩放常量无需跨 tsconfig 引用**

`electron/main.ts:472-474` 的 `ZOOM_MIN/ZOOM_MAX/ZOOM_STEP` 保持原样，作为主进程侧权威值不动。不要从 `../src/constants` import —— electron 与前端是两个独立 tsconfig/产物，跨目录 import 会把 `src/` 拉进 electron 编译并改变 `dist/electron` 输出结构（破坏 `main: dist/electron/main.js`）。跨进程一致性由 Step 2 的 `preload.constants` 暴露保证：前端优先读 preload 值，本地 `src/constants.ts` 仅作浏览器模式兜底。preload 中的 4 个常量与主进程常量同源，用注释标注「mirror electron/main.ts」即可，这是 Electron 进程隔离下的必要镜像。

- [ ] **Step 6: 验证**

Run: `npx tsc --noEmit -p tsconfig.json && npx tsc --noEmit -p electron/tsconfig.json && npm run lint`
Expected: 全绿，无未使用变量报错。

- [ ] **Step 7: 提交**

```bash
git add src/constants.ts electron/preload.ts src/electron.d.ts src/components/workspace/BrowserPanel.tsx
git commit -m "refactor: centralize zoom and panel constants"
```

---

### Task 5: 抽取通用面板拖拽 hook（去重三处）

**Files:**
- Create: `src/hooks/useResizablePanel.ts`
- Modify: `src/pages/ChatPage.tsx:69-108`
- Modify: `src/components/workspace/EnvironmentPanel.tsx:108-145`
- Modify: `src/components/workspace/BrowserPanel.tsx:54-101`

- [ ] **Step 1: 写 hook**

```ts
// src/hooks/useResizablePanel.ts
import { useEffect, useRef, useState, type MouseEvent } from 'react'

interface Options {
  initialWidth: number
  minWidth: number
  /** 'left' 面板：右拖增宽（clientX - startX）；'right' 面板：左拖增宽（startX - clientX） */
  side: 'left' | 'right'
  onDragStart?: () => void
  onDragEnd?: () => void
}

export function useResizablePanel({ initialWidth, minWidth, side, onDragStart, onDragEnd }: Options) {
  const [width, setWidth] = useState(initialWidth)
  const draggingRef = useRef(false)
  const startXRef = useRef(0)
  const startWidthRef = useRef(0)
  // 用 ref 持有最新回调，避免监听器在每次渲染时重建
  const cfgRef = useRef({ minWidth, side, onDragEnd })
  cfgRef.current = { minWidth, side, onDragEnd }

  useEffect(() => {
    const move = (e: MouseEvent) => {
      if (!draggingRef.current) return
      const { minWidth: min, side: s } = cfgRef.current
      const delta = s === 'left' ? e.clientX - startXRef.current : startXRef.current - e.clientX
      setWidth(Math.max(min, startWidthRef.current + delta))
    }
    const end = () => {
      if (!draggingRef.current) return
      draggingRef.current = false
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
      cfgRef.current.onDragEnd?.()
    }
    // 常驻监听：未拖动时 move/end 直接返回，无副作用
    document.addEventListener('mousemove', move)
    document.addEventListener('mouseup', end)
    window.addEventListener('blur', end)
    return () => {
      document.removeEventListener('mousemove', move)
      document.removeEventListener('mouseup', end)
      window.removeEventListener('blur', end)
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
    }
  }, [])

  const onResizeStart = (e: MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    draggingRef.current = true
    startXRef.current = e.clientX
    startWidthRef.current = width
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
    onDragStart?.()
  }

  return { width, setWidth, onResizeStart }
}
```

- [ ] **Step 2: ChatPage 接入**

在 `src/pages/ChatPage.tsx` 顶部 import 加入：
```ts
import { useResizablePanel } from '../hooks/useResizablePanel'
```

把第 69-108 行整段（editor 宽度 state + 三个 handler + cleanup effect）替换为：
```ts
  // 文件编辑器面板宽度：右侧拖拽手柄自由调节（仅保留极小下界防止面板拖消失）
  const {
    width: editorPanelWidth,
    onResizeStart: onEditorResizeStart,
  } = useResizablePanel({ initialWidth: 400, minWidth: 40, side: 'left' })
```

JSX 中 `style={{ width: editorPanelWidth }}` 与 `onMouseDown={onEditorResizeStart}` 保持不变。

- [ ] **Step 3: EnvironmentPanel 接入**

顶部 import 加入 `useResizablePanel`。把第 108-145 行（panelWidth state + resize refs/handlers + cleanup effect）替换为：
```ts
  const { width: panelWidth, onResizeStart: onResizeStart } = useResizablePanel({
    initialWidth: 200,
    minWidth: PANEL_MIN_WIDTH,
    side: 'left',
  })
```
（从 `../constants` import `PANEL_MIN_WIDTH`）。JSX 中 `width: panelWidth` 与 `onMouseDown={onResizeStart}` 保持不变。

- [ ] **Step 4: BrowserPanel 接入**

顶部 import 加入 `useResizablePanel`。把第 54-101 行替换为：
```ts
  const { width: panelWidth, onResizeStart } = useResizablePanel({
    initialWidth: 700,
    minWidth: PANEL_MIN_WIDTH,
    side: 'right',
    onDragStart: () => {
      if (isElectronEnv) window.electronAPI?.webview.setVisible(false)
    },
    onDragEnd: () => {
      // 恢复视图：ResizeObserver 随后把新 bounds 同步给主进程
      if (isElectronEnv) window.electronAPI?.webview.setVisible(true)
    },
  })
```
JSX 中 `style={{ width: \`${panelWidth}px\`, ... }}` 与 `onMouseDown={onResizeStart}` 保持不变。删除原第 97-101 行的 cleanup effect（已由 hook 内部处理）。

- [ ] **Step 5: 验证拖拽行为（编译 + 手工冒烟清单）**

Run: `npx tsc --noEmit -p tsconfig.json && npm run lint`
Expected: 全绿。
手动：dev 模式（`npm run dev` + `npm run dev:electron`）分别拖三个面板手柄，宽度随鼠标变化、松手停止、窗口失焦后不粘连；浏览器面板拖拽时 webview 隐藏/恢复正常。

- [ ] **Step 6: 提交**

```bash
git add src/hooks/useResizablePanel.ts src/pages/ChatPage.tsx src/components/workspace/EnvironmentPanel.tsx src/components/workspace/BrowserPanel.tsx
git commit -m "refactor: unify panel resize logic into useResizablePanel"
```

---

### Task 6: 删除死代码并修正类型

**Files:**
- Delete: `src/components/TitleBar.tsx`
- Modify: `src/components/WindowChrome.tsx:11-26`

- [ ] **Step 1: 确认无引用后删除**

Run: `grep -rn "TitleBar" src/ --exclude="TitleBar.tsx"; echo "---"; rm src/components/TitleBar.tsx`
Expected: grep 无输出（唯一命中是被删文件自身，已排除）。

- [ ] **Step 2: WindowChrome 用全局类型替换内联断言**

把第 12-16 行：
```ts
  const [isMax, setIsMax] = useState(false)
  const api = (window as unknown as { electronAPI?: {
    window: { minimize: () => void; toggleMaximize: () => void; close: () => void; onStateChange: (cb: (v: boolean) => void) => () => void }
    menu: { popup: (label: string, pos: { dx: number; dy: number }) => void }
  } }).electronAPI
```
替换为：
```ts
  const [isMax, setIsMax] = useState(false)
  const api = window.electronAPI
```

- [ ] **Step 3: 验证**

Run: `npx tsc --noEmit -p tsconfig.json && npm run lint && npm run format:check`
Expected: 全绿；若 format 失败，对改动文件执行 `npx prettier --write <files>` 后重跑。

- [ ] **Step 4: 提交**

```bash
git add -A src/components/TitleBar.tsx src/components/WindowChrome.tsx
git commit -m "refactor: remove dead TitleBar and inline type assertions"
```

---

### Task 7: 从 App.tsx 抽出首向导 SetupWizard

**Files:**
- Create: `src/components/setup/SetupWizard.tsx`
- Modify: `src/App.tsx`

- [ ] **Step 1: 创建 SetupWizard.tsx**

文件内容 = 原 `src/App.tsx` 第 95-605 行（`FirstTimeSetupProps` 接口 + `FirstTimeSetup` 函数）整体搬入，顶层补齐 import：

```ts
import { useEffect, useState } from 'react'
import {
  fetchSkills,
  fetchProviders,
  fetchSessions,
  type Skill,
  type ProviderInfo,
  type SessionInfo,
} from '../../api'
import { loadRoles, type Role } from '../../roles'
import type { AppConfig, ModelEntry } from '../../store'

interface FirstTimeSetupProps {
  config: AppConfig
  setConfig: (c: Partial<AppConfig>) => void
  onDone: () => void
}

// 原 FirstTimeSetup 函数体原样粘贴于此（第 101-605 行），仅把函数名改为 SetupWizard
export default function SetupWizard({ config, setConfig, onDone }: FirstTimeSetupProps) {
```

（原函数体中所有 `function FirstTimeSetup(...)` 改为 `export default function SetupWizard(...)`，函数体一行不改，保证行为等价。）

- [ ] **Step 2: 精简 App.tsx**

- 删除 import 中的 `fetchSkills, fetchProviders, fetchSessions, type Skill, type ProviderInfo, type SessionInfo`（保留 `checkHealth`）
- 删除 import `loadRoles, bootstrapRoles, type Role` 中的 `loadRoles, type Role`（保留 `bootstrapRoles`）
- 删除 `type AppConfig, type ModelEntry` import（保留 `useStore, flushRemoteSave`）
- 新增：`import SetupWizard from './components/setup/SetupWizard'`
- 把 JSX 中 `<FirstTimeSetup config={config} setConfig={setConfig} onDone={() => setShowSetup(false)} />` 改为 `<SetupWizard config={config} setConfig={setConfig} onDone={() => setShowSetup(false)} />`
- 删除文件末尾第 95-605 行的整个 `FirstTimeSetupProps` 接口与 `FirstTimeSetup` 函数（已搬走）

结果：`App.tsx` 只剩 `App()` 根组件（约 95 行），职责为 dark 模式、健康轮询、配置 bootstrap、flush 防抖、首向导开关、加载遮罩、渲染 `ChatPage`。

- [ ] **Step 3: 验证等价**

Run: `npx tsc --noEmit -p tsconfig.json && npm run lint && npm run format:check`
Expected: 全绿。
手工冒烟：启动向导 4 步（模型→角色→记忆→技能）点击/选中/上一步/下一步/开始使用行为与基线一致；每次启动仍弹出。

- [ ] **Step 4: 提交**

```bash
git add src/App.tsx src/components/setup/SetupWizard.tsx
git commit -m "refactor: extract SetupWizard from App"
```

---

### Task 8: 从 ChatPage 抽出流式 hook 与子组件

**Files:**
- Create: `src/hooks/useChatStream.ts`
- Create: `src/components/chat/PermissionDialog.tsx`
- Create: `src/components/chat/SessionRestore.tsx`
- Modify: `src/pages/ChatPage.tsx`

- [ ] **Step 1: 写 PermissionDialog.tsx**

```tsx
// src/components/chat/PermissionDialog.tsx
interface PermissionState {
  requestId: string
  name: string
  args?: Record<string, unknown>
  reason: string
}

interface Props {
  permission: PermissionState
  rememberChoice: boolean
  setRememberChoice: (v: boolean) => void
  onDecide: (allow: boolean) => void
}

export function PermissionDialog({ permission, rememberChoice, setRememberChoice, onDecide }: Props) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div
        className="w-full max-w-md rounded-2xl p-5 shadow-2xl border"
        style={{ background: 'var(--bg-secondary)', borderColor: 'var(--border)' }}
      >
        <p className="text-sm font-medium mb-3" style={{ color: 'var(--text)' }}>
          权限请求：<span className="font-mono">{permission.name}</span>
        </p>
        <p className="text-xs mb-3" style={{ color: 'var(--text-tertiary)' }}>
          {permission.reason}
        </p>
        <pre
          className="text-xs whitespace-pre-wrap break-all max-h-40 overflow-y-auto rounded-lg p-3 mb-4"
          style={{
            background: 'var(--bg)',
            color: 'var(--text-secondary)',
            border: '1px solid var(--border)',
          }}
        >
          {JSON.stringify(permission.args, null, 2)}
        </pre>
        <label
          className="flex items-center gap-2 text-xs mb-4 cursor-pointer"
          style={{ color: 'var(--text-secondary)' }}
        >
          <input
            type="checkbox"
            checked={rememberChoice}
            onChange={(e) => setRememberChoice(e.target.checked)}
          />
          记住我的选择
        </label>
        <div className="flex gap-2 justify-end">
          <button
            onClick={() => onDecide(false)}
            className="px-4 py-2 rounded-xl text-xs transition-all hover:opacity-70"
            style={{ background: 'var(--bg)', color: 'var(--text)' }}
          >
            拒绝
          </button>
          <button
            onClick={() => onDecide(true)}
            className="px-4 py-2 rounded-xl text-xs transition-all hover:opacity-70"
            style={{ background: 'var(--accent)', color: '#fff' }}
          >
            允许
          </button>
        </div>
      </div>
    </div>
  )
}
```

- [ ] **Step 2: 写 SessionRestore.tsx**

```tsx
// src/components/chat/SessionRestore.tsx
import type { ResumeStatus } from '../../api'

interface Props {
  info: ResumeStatus
  onResume: () => void
  onDiscard: () => void
}

export function SessionRestore({ info, onResume, onDiscard }: Props) {
  return (
    <div className="w-full max-w-2xl mx-auto mt-3 px-4 shrink-0">
      <div
        className="flex items-center justify-between gap-3 px-4 py-3 rounded-xl border text-xs"
        style={{ background: 'var(--bg-secondary)', borderColor: 'var(--border)' }}
      >
        <div className="min-w-0">
          <p className="font-medium" style={{ color: 'var(--text)' }}>
            检测到未完成的会话（第 {info.turn_n} 轮，可能因进程中断遗留）
          </p>
          {info.last_message?.content && (
            <p className="truncate mt-0.5" style={{ color: 'var(--text-tertiary)' }}>
              {info.last_message.content}
            </p>
          )}
        </div>
        <div className="flex gap-2 shrink-0">
          <button
            onClick={onDiscard}
            className="px-3 py-1.5 rounded-lg transition-all hover:opacity-70"
            style={{ background: 'var(--bg)', color: 'var(--text-secondary)' }}
          >
            放弃
          </button>
          <button
            onClick={onResume}
            className="px-3 py-1.5 rounded-lg transition-all hover:opacity-70"
            style={{ background: 'var(--accent)', color: '#fff' }}
          >
            恢复
          </button>
        </div>
      </div>
    </div>
  )
}
```

- [ ] **Step 3: 写 useChatStream.ts（搬移 sendMessage 及关联 state）**

hook 需要接收：`config`（AppConfig）、store 的 action 集合、以及 `onBrowserUrl(url)` 回调（用于 web_fetch 自动开浏览器）。签名：

```ts
// src/hooks/useChatStream.ts
import { useRef, useCallback } from 'react'
import { useStore, getActiveModel, type Choice, type AppConfig } from '../store'
import { chatStream, type ChatStreamEvent } from '../api'

type StoreActions = Pick<
  ReturnType<typeof useStore>,
  'addMessage' | 'setMessages' | 'appendToken' | 'updateLastMessage' |
  'appendToolStep' | 'updateLastToolStep' | 'finalizeRunningTools' |
  'streaming' | 'setStreaming' | 'setConfig'
>

interface Options {
  config: AppConfig
  actions: StoreActions
  onBrowserUrl: (url: string) => void
}
```

函数体：把 ChatPage 第 48-62 行的 `sessionUsage`/`abortRef`/`stoppedByUserRef`/`justGeneratedRef`/`lastLoadedSidRef` 相关 state/refs，第 131-166 行三个 effect（历史加载、恢复检测、用量清零），第 172-277 行 `sendMessage`，第 279-311 行 `handleStop`/`handlePermission`/`handleResume`/`handleDiscardResume`，整体搬入 hook。权限 state（`permission`/`rememberChoice`）也纳入 hook，`setPermission` 透出。

关键：`permission_request` 分支仍 `setPermission({...})`；`onBrowserUrl(String(event.args.url))` 替代原 `setBrowserUrl(...)` + `setWorkOpen(true)`（后者由 ChatPage 通过 `onBrowserUrl` 回调实现）。原 `handlePermission` 中 `respondPermission` 调用原样保留。

返回：
```ts
  return {
    sessionUsage,
    permission,
    rememberChoice,
    setRememberChoice,
    resumeInfo,
    setResumeInfo,
    sendMessage,
    handleStop,
    handlePermission,
    handleResume,
    handleDiscardResume,
    loadHistoryEffect: /* 用 useEffect 自执行，无需返回 */,
  }
```

> 执行注记：若把三个 effect 搬入 hook，`useChatStream` 内部直接调用 `useEffect`，无需返回 effect。hook 内部依赖 `config.sessionId`/`config.memoryMode`，签名中的 `config` 已传入。

- [ ] **Step 4: ChatPage 接入 hook 与子组件**

- 删除 import 中的 `chatStream, respondPermission, getResumeStatus, discardResume, type Choice, type ResumeStatus`（保留 `fetchSkills, fetchFileContent, fetchMessages, formatCost, formatTokens, type Skill, type SessionUsageSummary`——其中 `fetchMessages`/`formatCost`/`formatTokens`/`SessionUsageSummary` 若已随 hook 搬走则从本文件删除）
- 新增 import：
```ts
import { useChatStream } from '../hooks/useChatStream'
import { PermissionDialog } from '../components/chat/PermissionDialog'
import { SessionRestore } from '../components/chat/SessionRestore'
```
- 在 store 解构之后调用：
```ts
  const {
    sessionUsage, permission, rememberChoice, setRememberChoice,
    resumeInfo, sendMessage, handleStop, handlePermission,
    handleResume, handleDiscardResume,
  } = useChatStream({
    config,
    actions: store,
    onBrowserUrl: (url) => { setBrowserUrl(url); setWorkOpen(true) },
  })
```
- 删除第 48-62 行搬走的 state/refs、第 131-166 行三个 effect、第 172-311 行搬走的函数与 ref。
- 把第 393-445 行权限弹窗 JSX 整体替换为：
```tsx
      {permission && (
        <PermissionDialog
          permission={permission}
          rememberChoice={rememberChoice}
          setRememberChoice={setRememberChoice}
          onDecide={handlePermission}
        />
      )}
```
- 把第 557-592 行恢复条 JSX 整体替换为：
```tsx
          {resumeInfo && (
            <SessionRestore info={resumeInfo} onResume={handleResume} onDiscard={handleDiscardResume} />
          )}
```

- [ ] **Step 5: 验证行为不变**

Run: `npx tsc --noEmit -p tsconfig.json && npm run lint && npm run format:check && npm test`
Expected: 全绿。
手工回归清单（对照基线包）：发消息流式渲染、停止按钮、权限弹窗允许/拒绝/记住、崩溃恢复条出现与两个按钮、web_fetch 自动打开浏览器、会话切换用量清零、历史消息加载不丢首条消息。

- [ ] **Step 6: 提交**

```bash
git add src/hooks/useChatStream.ts src/components/chat/PermissionDialog.tsx src/components/chat/SessionRestore.tsx src/pages/ChatPage.tsx
git commit -m "refactor: extract chat stream hook and dialog components"
```

---

### Task 9: 抓 DOM/截图时序改为事件驱动

**Files:** Modify `electron/main.ts:330-385`

- [ ] **Step 1: 用单一可配置延时函数替换固定 setTimeout**

在 `webview:open` handler 内，把第 335-372 行的 `scheduleCurrentShot` 与 `scheduleCurrentDom` 两个函数替换为：

```ts
    // 渲染稳定后抓当前页：事件驱动 + 单一可配置延时，避免慢页面抓空
    const RENDER_SETTLE_MS = Math.max(
      0,
      Number(process.env.MOE_RENDER_SETTLE_MS) || 1200
    )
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
```

- [ ] **Step 2: 事件回调改用新函数**

把第 374-384 行的两个监听器中的 `scheduleCurrentShot()` / `scheduleCurrentDom()` 调用全部替换为 `captureCurrentPage()`：

```ts
    webView.webContents.on('did-finish-load', () => {
      injectToolbar()
      notifyNavState()
      captureCurrentPage()
    })
    webView.webContents.on('did-navigate', () => {
      notifyNavState()
      captureCurrentPage()
    })
```

- [ ] **Step 3: 验证**

Run: `npx tsc --noEmit -p electron/tsconfig.json && npm run lint && npm test`
Expected: 全绿。
手工：内置浏览器打开一个动态渲染页面，确认 `os.tmpdir()/moe-browser-current.json` 含渲染后正文而非空壳；快速连续导航不产生多次抓图（防抖生效）。

- [ ] **Step 4: 提交**

```bash
git add electron/main.ts
git commit -m "fix(browser): event-driven DOM capture with debounce"
```

---

### Task 10: 同步 README、最终打包、回归与打 tag

**Files:**
- Modify: `README.md`
- Modify: `docs/superpowers/specs/2026-12-17-desktop-rebuild-design.md`

- [ ] **Step 1: README 增加打包分发章节**

在 §3.3 三种启动路径之后（第 137 行后）插入：

```markdown
### 3.4 打包分发（Windows x64）

```bash
npm install
npm run dist:win        # = npm run build && electron-builder --win --x64
```

产物在 `dist-package/`：
- `MOE-Agent-Setup-0.1.0.exe` —— NSIS 安装包（可选安装目录、创建桌面/开始菜单快捷方式）
- `win-unpacked/MOE Agent.exe` —— 免安装版，直接双击运行

打包布局：`electron-builder.yml` 为唯一配置源；`dist/backend/**` 解包到 `resources/app.asar.unpacked/`，`skills/` 与 `icon.png` 外置到 `resources/`；主进程以 `app.isPackaged` 区分路径，daemon 由 `MOE_RESOURCES_PATH` 环境变量获知资源根。DevTools Network 在打包版同样不应出现 `127.0.0.1:8720`。
```

- [ ] **Step 2: README 文件树与 §10 状态更新**

- §9 文件树：在 `electron/` 下加 `electron-builder.yml` 说明；在 `src/` 下加 `constants.ts`、`hooks/useResizablePanel.ts`、`hooks/useChatStream.ts`、`components/setup/SetupWizard.tsx`、`components/chat/PermissionDialog.tsx`、`components/chat/SessionRestore.tsx`；删除 `components/TitleBar.tsx` 条目 BrowserPanel 描述里"iframe + 文本兜底"改为"Electron WebContentsView（iframe + 文本兜底回退）"。
- §10 后续计划：删除"Webview 拖拽调整大小"（已完成：通用 hook）、把"多会话管理"保持、新增"打包分发（已完成）"到已完成里程碑。
- 运行 `node scripts/check-readme-numbers.mjs` 相关校验：`npm test` 已覆盖，确保断言数字未漂移。

- [ ] **Step 3: 设计文档更新实施状态**

在设计文档末尾「实施记录」追加最终打包结果、验证清单逐项结论（基线包 + 最终包）、已知差异。

- [ ] **Step 4: 全量静态验证**

Run:
```bash
npx tsc --noEmit -p tsconfig.json
npx tsc --noEmit -p backend/tsconfig.json
npx tsc --noEmit -p electron/tsconfig.json
npm run lint
npm run format:check
npm test
npm run check:providers
```
Expected: 全绿（lint 可能有存量 warning，须确认无新增 error）。

- [ ] **Step 5: 打最终包**

Run: `npm run dist:win`
Expected: `dist-package/` 生成新的安装包与免安装目录，无 ERR。

- [ ] **Step 6: 最终包冒烟（同一清单）**

Run: `"./dist-package/win-unpacked/MOE Agent.exe"`
逐项确认：窗口打开 → 首向导 → 发消息流式回复 → 内置浏览器导航 → 文件树/编辑器 → 设置 7 tab → 权限弹窗（触发一次工具调用）→ 崩溃恢复条（可选）→ devtools 无 HTTP 请求 → 关闭后 daemon 退出。任一项失败则修复后重打包。

- [ ] **Step 7: 提交全部剩余改动**

```bash
git add README.md docs/superpowers/specs/2026-12-17-desktop-rebuild-design.md
git commit -m "docs: sync README with packaged desktop build"
```

- [ ] **Step 8: 打 git tag**

Run:
```bash
git tag -a v0.1.0 -m "v0.1.0: distributable Windows desktop build"
git tag -l
git log --oneline -1
```
Expected: `v0.1.0` 出现在 tag 列表；HEAD 为文档同步提交。若 `v0.1.0` 已存在，改用 `v0.1.1` 并在 README 同步版本号。

---

## 自检对照（spec coverage）

- 背景/目标 → Task 1-3（打包）+ Task 4-9（重构）+ Task 10（tag）
- 生产路径双分支 → Task 2（daemon/icon/skills/resourcesPath/校验）
- 传输与后端 → Task 2（子进程 env + 保留 watchdog，未改协议）
- 错误处理 → Task 2（缺文件显式报错）、Task 9（抓图失败日志 + 防抖）
- 打包配置 → Task 1（electron-builder.yml + dist:win + asarUnpack/extraResources）
- 重构 A-E → Task 6(A/D) / Task 4(B/D) / Task 5(B) / Task 7(C) / Task 8(C) / Task 9(E)
- 文档同步 → Task 10
- 验证三层 → 每个 Task 的验证步 + Task 3/10 的打包冒烟
- 提交与 tag → 每 Task 提交 + Task 10 Step 8
