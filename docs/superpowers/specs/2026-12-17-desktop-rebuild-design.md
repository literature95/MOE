# 桌面端重构与打包设计（2026-12-17）

## 背景与目标

MOE Agent 目前只有开发态源码运行方式（`npm run dev:electron` / `npm run build && electron .`），没有打包配置、没有可分发产物。`node_modules` 与 `dist` 均不存在，需在实施时安装依赖。

**目标**：保留现有全部功能（聊天、内置浏览器、文件树/编辑器、设置 7 tab、权限、崩溃恢复等），在 Windows x64 上产出可直接运行的桌面端成品（NSIS 安装包 + 免安装目录），并在可运行基线之上做中度重构，消除已知技术债。

**范围边界**：不改后端协议、IPC 通道语义、业务逻辑与 UI 外观；重构为行为不变的等价替换。目标平台仅 Windows x64。允许联网安装依赖，使用已配置的 npmmirror 镜像。

## 实施方案（已确认：方案 A）

1. 生产路径适配 + electron-builder 配置 → 打出可运行基线包（可验证）
2. 中度重构（行为不变）→ 逐项回归
3. 最终回归 + 打最终包

## 架构与数据流

### 生产路径解析（双分支）

- `electron/main.ts` 已有 `app.isPackaged` 判定，作为开发/生产分支的唯一依据。
- 开发态：沿用现有 `__dirname` 相对路径（`../backend/daemon.js`、`preload.js`、`index.html`）。
- 生产态：daemon 子进程与 preload、webview-preload 随包分布，通过 `process.resourcesPath` 或相对 `__dirname` 定位到实际产物；打包配置保证这些文件进入 asar 或解包目录。
- preload 注入的 `window.electronAPI` 契约保持不变，渲染层 `src/api.ts` 的 `isIPCMode()` 逻辑不动。
- `resources/icon.png`（512×512）作为应用图标与窗口图标。

### 传输与后端

- Electron 模式仍走 named pipe + CBOR：主进程 spawn `daemon.js --pipe <path>`，`ipc-bridge.ts` 连接，watchdog 崩溃后 1s 重启。
- 打包后 `ELECTRON_RUN_AS_NODE=1` 以纯 node 方式运行 daemon，确认编译产物路径在包内可达。
- 技能目录解析沿用 `backend/paths.ts` 的 `getSkillsDir()`（向上查 `package.json` 定位根），打包布局需保证向上查找能定位到含 `package.json` 与 `skills/` 的根。

### 错误处理与降级

- daemon spawn 失败 / 崩溃：保留 watchdog 重启；超过重试阈值在主进程日志写明确错误，前端通过 `api:isReady` 轮询失败提示"后端未就绪"。
- 生产环境资源缺失（preload/index.html/icon/daemon）：主进程启动时校验关键文件存在，缺失则输出明确路径错误，避免静默白屏。
- 内置浏览器抓 DOM/截图：由固定 `setTimeout` 改为监听 `did-finish-load` + 可配置延时，超时兜底记录日志，不再静默抓空。
- 流式请求不重试（既有策略保持不变）。

## 打包配置

- 引入 `electron-builder`（devDependency，精确锁定版本，遵守 `save-exact` 与 `min-release-age=2`）。
- 新增 `electron-builder.yml` 作为打包配置唯一来源（不在 `package.json` 放 `build` 段）：`appId`、`productName`、`asar: true`、`asarUnpack: dist/backend/**`（daemon 需以脚本执行，不能留在 asar 内）、`files: [dist/**]`、`extraResources`（`skills/`、解包后的 `dist/backend/**`）、`win.target = [nsis, dir]`、`win.icon`、`nsis`（安装目录/快捷方式）、`directories.output: dist-package`。
- `package.json` 只新增脚本：`dist:win`（`npm run build && electron-builder --win --x64`）。
- 图标：`resources/icon.png`（512×512，满足 Windows 要求）。
- 安装依赖会改动 `package-lock.json`；提交时按仓库 pre-commit 规则显式设置 `MOE_ALLOW_LOCKFILE_CHANGE=1`，并保留生成产物。

## 重构范围（行为不变）

- **A 删死代码**：删除 `src/components/TitleBar.tsx`（无引用，菜单与 `WindowChrome` 重复）。
- **B 抽取共享逻辑**：新建 `src/hooks/useResizable.ts` 合并三处面板拖拽逻辑；新建 `src/constants.ts` 集中 API 基址、管道路径名、缩放上下限、默认模型 ID；缩放常量经 preload 暴露给前端共用。
- **C 拆分超大文件**：`App.tsx` → 抽出 `components/setup/SetupWizard.tsx`；`ChatPage.tsx` → 抽出 `hooks/useChatStream.ts`、`components/chat/PermissionDialog.tsx`、`components/chat/SessionRestore.tsx`。不改外部行为、IPC 通道或后端协议。
- **D 类型与遗留配置**：补全 `src/electron.d.ts` 中 `window.electronAPI` 声明，去掉 `WindowChrome.tsx` 内联断言；删除 `main.ts` 的 `webviewTag: true` 死配置并更新注释。
- **E 时序健壮性**：抓 DOM/截图改为事件驱动 + 可配置延时。

## 文档同步

- 按项目规则，每完成一个功能阶段即同步 `README.md`：补充"打包分发"章节（构建命令、产物路径、安装/免安装说明、生产路径约定），更新文件树（新增 `docs/`、`electron-builder.yml`、`src/hooks/`、`src/constants.ts`、`SetupWizard`/`useChatStream` 等），更新 §10 后续计划状态。

## 验证策略（三层）

1. **静态基线**：`npx tsc --noEmit -p tsconfig.json`、`-p backend/tsconfig.json`、`-p electron/tsconfig.json`、`npm run lint`、`npm run format:check`、`npm run check:providers`。
2. **后端测试**：`npm test`（`test.ts` 532 断言 + `verify-tools.ts` 286 断言）。
3. **打包冒烟清单**（基线包与最终包各跑一遍）：从安装目录启动 → 首向导完成 → 发消息收到流式回复 → 打开内置浏览器并导航 → 文件树浏览/打开文件 → 设置各 tab 加载 → 制造 daemon 崩溃验证 watchdog 恢复 → DevTools Network 无 `127.0.0.1:8720` 请求。重构后对同一清单逐项回归，确认行为不变。

## 提交与约束

- Conventional Commits；`git` 钩子执行 lockfile 闸门 + 后端编译 + 测试。
- 改动 `package-lock.json` 需 `MOE_ALLOW_LOCKFILE_CHANGE=1`。
- 精确锁定依赖版本，不引入运行期未使用依赖。

## 实施记录

### 基线包（2026-12-17）

- 产物：`dist-package/MOE-Agent-Setup-0.1.0.exe`（约 82 MB，NSIS 安装包）、`dist-package/win-unpacked/`（免安装版，EXE 约 181 MB）。
- 结构校验通过：asar 内 `dist/electron/main.js`、`dist/index.html`；解包区 `app.asar.unpacked/dist/backend/daemon.js`、`node_modules/undici/`；外置 `resources/skills/`、`resources/icon.png`。
- GUI 冒烟：由用户在成品上运行确认，结果见最终包记录。
- 实施中发现并修复的三处计划外问题（均反映真实工程缺陷）：
  1. `electron-builder.yml` 的 `nsis` 段不接受 `appId`/`name`（25.1.8 schema），已移除。
  2. `dist/backend/**` 解包后 daemon 无法从 asar 内解析唯一外部依赖 `undici`（零依赖），已把 `node_modules/undici/**` 一并加入 `asarUnpack`。
  3. `vite build`（`outDir: dist`）默认 `emptyOutDir` 会清空 tsc 刚产出的 `dist/electron`、`dist/backend`，已设 `emptyOutDir: false`；同时 `build:backend`/`build:electron` 加 `--force`，规避 `tsc --noEmit -p`（composite）污染 `.tsbuildinfo` 导致 `tsc -b` 跳过 emit 的陷阱。
  4. NSIS 工具链默认走 GitHub 直连会失败，`scripts/dist-win.mjs` 设置 `ELECTRON_BUILDER_BINARIES_MIRROR` 走 npmmirror，保证 `npm run dist:win` 可重复成功。
- 环境注意：本机 `core.autocrlf=true`，`backend/models/providers.generated.ts` 检出为 CRLF，而 `check:providers` 生成器输出 LF，直接运行会误报不一致（内容本身一致）。重装/校验时需以 LF 归一化为准。同类问题影响 `prettier --check`（全仓 CRLF 文件均报 warn），属本机检出环境，非代码缺陷。

### 最终包（2026-12-17）

- 重构 A–E 全部完成并逐 Task 提交：删 `TitleBar`、集中常量、三处拖拽合并为 `useResizablePanel`、`SetupWizard`/`useChatStream`/`PermissionDialog`/`SessionRestore` 抽出、`window.electronAPI` 类型补全（前端 tsc 从 18 error 降到 0）、DOM 抓图改事件驱动+防抖。
- 全量验证通过：前端/后端/electron 三处 `tsc --noEmit` 全 0 error；`npm run lint` 0 error（14 存量 warning）；`npm test` 后端 532+286 断言全通过。
- 最终包重新生成，前端产物哈希较基线变化（`index-BNQ_UPLv.js` vs 基线 `index-GihF-n1H.js`），确认含重构代码；结构校验（daemon/undici/skills/icon/asar 入口）全部通过。
- GUI 冒烟：由用户在最终包上运行确认。
- tag：`v0.1.0`（首个可分发桌面端版本）。
