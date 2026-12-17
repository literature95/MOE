# 工作模式（Work Mode）设计文档

日期：2026-12-17
状态：已确认，进入实施

## 1. 背景与目标

现有 MOE Agent 只有「对话模式」。本次新增「工作模式」：左侧是项目输入文档，右侧是项目中可能被 AI 编辑的文档页面。
输入文档（通常不变，但一旦修改）停顿 5 秒会自动保存并触发 AI：AI 阅读输入文档里的编辑要求，自行判断并修改工作区内对应的输出文档（一个或多个），每次覆盖前保留历史快照以便撤回。

## 2. 入口与模式切换

- 在窗口标题栏下方增加一条细模式栏，分段按钮 `对话 | 工作`。
- 对话模式保持原 ChatPage 全部行为不变。
- 工作模式主区域为左右两栏（中间可拖拽调宽，复用 `useResizablePanel`）：
  - 左：输入文档编辑区（约 380px 起，可拖拽）。
  - 右：编辑文档多标签页面区。
- 两种模式组件都常驻挂载，用 `display:none` 切换，切换不丢失当前编辑内容与标签状态。

## 3. 左侧：输入文档

- 未选择时为空态 + 「选择输入文档」按钮；弹窗浏览当前工作区文件树（`/api/workspace/tree|subtree`），选择 1 个文本文件。
  - 二进制文件 / 超过 1MB 由 `/api/workspace/read` 校验并提示错误。
- 选择结果持久化到配置字段 `workInputPath`（`setConfig({ workInputPath })`，自动 PATCH 到后端配置）。
- 选中后为纯文本编辑区：
  - 停止输入 5 秒 → 自动保存（`/api/workspace/write`）→ 若保存成功立即触发 AI 运行。
  - 顶栏显示文件名/路径、更换输入文档按钮、保存状态（保存中/已保存/保存失败）、「立即运行」按钮（输入不变也可手动重跑）。
- 输入文档由 AI 通道视为只读：AI 写入工具拒绝修改该路径。

## 4. 右侧：编辑文档页面

- 顶部标签栏：AI 改动/新建的文档全部加入标签，运行中每次 `file_changed` 即新增/更新对应标签并激活，运行结束时停在**最后一个被改动的文档**。
- 标签可关闭（仅关闭显示，不删除文件）。
- 「打开文件」按钮：打开同一文件选择弹窗，手动打开工作区内任意文本文件；用户可手动编辑。
- 每个标签页内为直接编辑的文本区：
  - 手动输入停顿约 800ms 自动保存，走 `/api/work/save`（保存前若内容有变化先快照旧内容，reason=`manual`）。
  - 收到 AI 的 `file_changed` 事件时重新拉取磁盘最新内容刷新该标签（旧的磁盘内容已由后端在写入前快照）。
- 页头右上角「历史版本」按钮：打开历史侧栏/弹窗：
  - 列出该文件最近 20 版（时间、来源 AI/手动/恢复、大小）。
  - 点击某版预览全文（只读）。
  - 「恢复此版本」：先快照当前内容（reason=`restore`），再写入所选旧版本，之后刷新页面与列表。

## 5. 后端：AI 运行通道

- 新增后端模块 `backend/work.ts`，导出流式生成器 `streamWork(body, signal)`。
- 新增流式接口：
  - HTTP：`POST /api/work/run`（SSE，`data: JSON\n\n`），`text/event-stream`。
  - IPC：复用协议 `stream:start`，body 带 `work: true` 区分聊天流；pipe 层按标记分发到 `streamWork`。
- 请求体：`{ work: true, ws_path, input_path, config: { provider, base_url, api_key, model, temperature } }`（前端按当前活跃模型派生，和聊天一致）。
- 运行逻辑：
  1. 校验工作区存在、输入文档在工作区内且为文本（≤1MB、非二进制），读取最新输入文档内容。
  2. `setWorkspace(ws_path)`，从 `getAllTools(workspace)` 中仅筛选文件类工具：`read_file`、`grep`、`glob`、`list_files`、`write_file`、`edit_file`（不含 bash/网络/子代理等）。
  3. 包装 `write_file` / `edit_file`：
     - 解析目标绝对路径；等于输入文档路径 → 抛错拒绝。
     - 调用原工具前记录旧内容（若存在）；调用成功后若内容有变化则把旧内容快照写入历史（reason=`ai`），并 push `file_changed` 事件（`{ path: 相对路径, created }`）。失败的写入不产生快照/事件。
  4. 固定系统提示：说明输入文档中包含编辑要求，AI 自行判断需新建/修改工作区中的哪些输出文档（一个或多个），保留未要求改动的内容，不改输入文档，完成后简短总结。
  5. 用户消息直接携带输入文档全文与路径，由 `runTurn`（`backend/agent.ts`）执行独立工具循环（最多 30 轮），不写入 `~/.moe-agent/sessions`、不污染聊天会话历史。
- 事件类型 `WorkStreamEvent`：
  - `{ type: 'status', message }`
  - `{ type: 'tool_start', name, args }`
  - `{ type: 'tool_end', name, ok }`
  - `{ type: 'file_changed', path, created }`
  - `{ type: 'done', changed: [{ path, created }], summary }`
  - `{ type: 'error', message }`
- 边界：
  - 无活跃模型/模型参数缺失 → `error` 事件提示。
  - 模型调用失败（stopReason=error）→ `error` 事件。
  - 只有模型能调用白名单内工具；路径越界由 workspace 工具自身 `_resolve` 拒绝。

## 6. 并发与排队

- 运行期间不锁右侧编辑、不提供取消按钮。
- 运行中左侧再次保存（停止 5 秒触发）→ 记录待办；当前运行结束后用最新输入文档再跑一次；多次变动合并为一次。
- 运行出错时清除待办，避免错误循环。

## 7. 历史版本存储与接口

- 模块 `backend/work-history.ts`，目录 `~/.moe-agent/work-history/`（可用测试 setter 重定向），不污染项目工作区。
- 文件名：`sha1(规范化绝对路径).json`；内容 `{ path, versions: [{ id, time, size, reason, content }] }`。
- 上限 20 版：超出丢弃最旧；新快照与最新一条内容相同则去重跳过。
- 历史接口（走 `dispatch`）：
  - `GET /api/work/history?ws_path=&file_path=` → `{ versions: [{ id, time, size, reason }] }`
  - `GET /api/work/history/item?ws_path=&file_path=&id=` → `{ content, version }`
  - `POST /api/work/history/restore` `{ ws_path, file_path, id }` → 快照当前 → 写入旧内容 → `{ ok, content }`
  - `POST /api/work/save` `{ ws_path, file_path, content }` → 快照当前（有变化）→ 写入 → `{ ok }`

## 8. 前端模块划分

- `src/api.ts`：
  - 新增 `WorkStreamEvent`、`workStream(body, signal)`（IPC/HTTP 双通道，复用流式基础设施）。
  - 新增 `saveWorkFile`、`fetchWorkHistory`、`fetchWorkHistoryItem`、`restoreWorkHistory`。
- `src/components/work/FilePickerModal.tsx`：工作区文件选择弹窗（目录层级浏览，点击目录进入、点击文件选中，支持返回上级）。
- `src/components/work/HistoryDrawer.tsx`：历史版本列表 + 预览 + 恢复。
- `src/pages/WorkModePage.tsx`：工作模式主页面（左侧输入文档 + 右侧多标签 + 状态栏 + 运行/排队逻辑）。
- `src/pages/ChatPage.tsx`：增加模式切换栏、常驻挂载 WorkModePage。
- `src/store.ts`：`AppConfig` 增加 `workInputPath?: string`（默认 `''`）。
- `electron/preload.ts` / `electron/ipc-bridge.ts` / `src/electron.d.ts` / `backend/protocol.ts`：放宽流式 body 类型以支持工作流。

## 9. 验证

- 后端测试（`backend/test.ts` 新增断言）：
  - 快照保留上限 20 且去重；手动保存/恢复前快照；历史列表/读取/恢复接口。
  - `streamWork` 使用 mock LLM：验证工具白名单、写前快照、`file_changed` 事件、禁止写输入文档、失败写入不产生快照。
  - 配置 `workInputPath` 经 dispatch PATCH 可持久化。
- 前端：`tsc --noEmit -p tsconfig.json`、`npm run lint`。
- 全量：`npm test`（含 verify-tools）、`npm run dist:win` 重新产出免安装版 `dist-package/win-unpacked/` 与安装包。
- README 同步工作模式说明、接口表与断言数字。

## 10. 实施记录

- 已实现：`backend/work-history.ts`、`backend/work.ts`、`/api/work/*` 路由、`/api/work/run` SSE 与 IPC `stream:start`（`work: true`）、`src/pages/WorkModePage.tsx`、`src/components/work/FilePickerModal.tsx`、`src/components/work/HistoryDrawer.tsx`、模式切换栏。
- 验证：`tsc --noEmit`（前端/backend/electron）0 错误；`npm run lint` 0 error（14 既有 warning）；`npm test` 通过（test.js 563 断言 + verify-tools.js 286 断言，共 849）；`npm run dist:win` 重新产出 `dist-package/MOE-Agent-Setup-0.1.0.exe` 与免安装版 `dist-package/win-unpacked/MOE Agent.exe`。
- 已知限制：AI 运行期间不锁右侧编辑；若用户正在输入且 AI 同时覆盖同一文件，以磁盘最新内容为准（覆盖前旧内容已入历史可恢复）。
