# MOE 内置工具集扩展规划

> 目标：向 Claude Code 学习工具设计范式，将 MOE 内置工具集从 12 个扩展至 29+N 个（N = MCP 动态工具），分 5 阶段实施，总工期约 10-15 天。

## 1. 背景与现状

MOE 现有工具（12）：grep、glob、read_file、write_file、edit_file、web_fetch、web_search、bash、powershell、enter_plan_mode、exit_plan_mode、agent（3 种子类型，前台递归）。

现状约束：
- `registry.ts` 静态 `ALL_TOOLS` 数组，FLAGS 控制 concurrent/truncate
- 权限白名单为硬编码字符串集合（`permissions.ts` 的 SAFE_FILE_TOOLS/READONLY_TOOLS/PATH_ARG_KEYS）
- ~~存在 3 份 ToolDef 副本（`types.ts:56`、`workspace.ts:121`、`models/llm.ts:27`）~~ → **已完成统一：`types.ts` 为唯一定义源，`workspace.ts` re-export 兼容 6 个下游引用，`llm.ts` 直接导入（2026-08-04 ✅）**
- read_file 仅文本；无测试，有 `verify-tools.ts` 校验脚本
- 每加一个工具必须联动 5 处：权限白名单、FLAGS、SUBAGENT_TYPES 过滤、plan 只读集、前端渲染

## 2. 学习基线：Claude Code 工具设计范式（src/Tool.ts）

| 范式 | CC 实现 | MOE 改造点 |
|---|---|---|
| 工具对象字段 | name/aliases/inputSchema/description()/prompt()/call/validateInput/checkPermissions/isEnabled/isReadOnly/isDestructive/isConcurrencySafe/getPath/maxResultSizeChars/render* | ToolDef 补 6 字段（见阶段 0） |
| fail-closed 默认 | `buildTool()` 兜底：isReadOnly→false、isDestructive→false、checkPermissions→allow 委托通用系统 | 保持 MOE 现有 decide() 决策链 |
| 权限 = 每工具实现 | checkPermissions 委托共享引擎；读=工作区内自动 allow；bash 写=默认 ask | MOE 已同构，补 getPath/isReadOnly 输入源 |
| 装配集中门控 | getTools() 过滤 isEnabled() + deny 规则 | registry 加 isEnabled 过滤 |
| 输出处理 | maxResultSizeChars 大输出落盘 persisted-output；图片输出检测 | 新增落盘机制 |
| 参数 schema | zod strictObject + .describe() 字段说明 | 保留 JSON schema + validateInput 校验钩子 |

## 3. 阶段 0：工具层基础设施改造（0.5-1 天）

1. ~~统一 ToolDef：以 `types.ts` 为准，删除 `workspace.ts:121`、`models/llm.ts:27` 两处副本~~ → **✅ 已完成**（lint/tsc 双绿）
2. ~~ToolDef 扩展~~ → **✅ 已完成**（2026-08-04）：`types.ts` 新增 6 字段（validateInput/isReadOnly/isDestructive/getPath/isEnabled/maxResultSizeChars）+ 4 个分类元数据（category/planSafe/needsWorkspace/visualInput），全部可选向后兼容；双 tsc + lint 全绿
3. ~~**registry.ts**：`registerTool()` 动态注册（Map），ALL_TOOLS 改由注册表生成 + isEnabled 过滤；新增 `getReadonlyTools()`/`getPlanSafeTools()` 派生函数~~ → **✅ 已完成**（2026-08-04）：`registered` Map + `registerTool()`；`getAllTools(workspace?)`（isEnabled 门控 + needsWorkspace 过滤）；`ALL_TOOLS` 快照兼容旧引用；`executeToolCall` 改经 getAllTools 异步 dispatch
4. ~~**permissions.ts**：SAFE_FILE_TOOLS/READONLY_TOOLS 改为"元数据推导 + 显式覆盖合并"；`decide()` 增加 getPath 路径判定与 isReadOnly 自动放行分支~~ → **✅ 已完成**（2026-08-04）：merged* 三集合（显式 Set ∪ 元数据推导）；decide() 新增 getPath 精确越界判定 + isReadOnly 自动放行（'read-only operation'）；plan 模式改用 mergedPlanSafeTools（新文案 'plan mode requires approval for write/execute'）；isSafeOperation 改用 mergedSafeFileTools
5. ~~**输出落盘**：`pipeline.ts` finalize 前，>maxResultSizeChars 的结果写临时文件，返回 `<persisted-output>` 预览 + 路径~~ → **✅ 已完成**（2026-08-04）：`persistLargeOutput()` 写 `os.tmpdir()/moe-persisted/<tool>-<ts>-<rand>.txt`，800 字符预览 + `[output persisted]` 包裹，落盘失败回退原结果；在截断前按 `toolDef.maxResultSizeChars` 触发
6. ~~**verify-tools.ts** 扩展元数据一致性校验 + `test.ts` 补用例~~ → **✅ 已完成**（2026-08-04）：verify-tools 新增 [14] 段（结构完整性/动态注册/isEnabled 门控/needsWorkspace 门控/派生函数/大输出落盘，[10] 段改为网络离线宽容）；test.ts 新增 [22] 段 5 断言；test.js 95 通过 0 失败、verify-tools.js 83 通过 0 失败、lint + 双 tsc 全绿

> **阶段 0 验收 ✅（2026-08-04）**：lint 0 告警；backend/frontend/electron tsc exit 0；`node dist/backend/test.js` 95 通过；`node dist/backend/verify-tools.js` 83 通过。进入阶段 1。

## 4. 目标工具集（29 静态 + MCP 动态）

### 4.1 现有工具升级（10 个）

| 工具 | 新增参数 | 行为对齐 |
|---|---|---|
| read_file | `offset` `limit` `pages` | 多模态：图片 base64 data URL（≤5MB）；PDF 文本流提取（v1 零依赖，失败降级）；.ipynb 转 markdown cells；超 token 预算抛错；concurrent:true/truncate:head/readonly/planSafe |
| write_file | — | 输出侧补 structuredPatch + gitDiff |
| edit_file | `replace_all` | **必须先 read + mtime 校验拒绝陈旧编辑**；输出补 diff；truncate:none |
| glob | `path` | 其余不变 |
| grep | `-A` `-B` `-C` `context` `output_mode`(content/files/count) `head_limit` `offset` `-i` `-n` `type` `glob` | 对齐 rg 全参数 |
| bash | `description` `run_in_background` | isReadOnly 命令自动 allow（git status/ls/pwd 等）；大输出落盘 |
| powershell | 同上 | 同上（仅 Windows 启用，isEnabled 门控） |
| web_fetch | `prompt`（必填） | 对抓取内容的处理指令 |
| web_search | `allowed_domains` `blocked_domains` | — |
| agent | `model` `name` `run_in_background` | 后台化：spawn 独立 runTurn 不 await，返回 agent_id，并发上限 3 |

### 4.2 新增工具（19 个）

| 类别 | 工具 | 参数 | 权限 |
|---|---|---|---|
| 文件 | notebook_edit | notebook_path/cell_id/new_source/cell_type/code\|markdown/edit_mode/replace\|insert\|delete | 工作区内 allow |
| 执行 | git_status | — | readonly+planSafe+explore 可见 |
| 执行 | git_diff | path?/staged? | readonly+planSafe+explore 可见 |
| 执行 | git_log | limit?(≤50) | readonly+planSafe+explore 可见 |
| 执行 | git_commit | message/paths? | 默认 ask + 记忆放行 |
| 任务 | task_create | subject/description/metadata | allow（落盘受限目录） |
| 任务 | task_get | task_id | readonly+planSafe |
| 任务 | task_list | status? | readonly+planSafe |
| 任务 | task_update | task_id/status/subject/description/addBlocks/owner | allow |
| 任务 | task_stop | task_id | ask |
| 自动化 | cron_create | cron(5 段)/prompt/recurring/durable | ask |
| 自动化 | cron_list | — | readonly+planSafe |
| 自动化 | cron_delete | job_id | ask |
| 编排 | agent_get_status | agent_id | readonly |
| 编排 | agent_cancel | agent_id | ask |
| 提问 | ask_user | questions(1-4 项: question/header/options/multiSelect) | allow（复用权限 wait 机制，60s 超时回退） |
| GUI | screenshot | url? | 默认 ask（画面可能含敏感信息） |
| MCP | mcp_list_resources | server? | ask |
| MCP | mcp_read_resource | server/uri | ask |
| MCP | mcp__*（动态） | 服务器 listTools 结果 | 一律默认 ask，子代理不可见 |

### 4.3 权限矩阵

| 级别 | 工具 |
|---|---|
| readonly+planSafe+子代理可见 | read_file、grep、glob、web_fetch、web_search、git_status、git_diff、git_log、task_list |
| 工作区内 allow（写） | write_file、edit_file、notebook_edit、task_create、task_update |
| 默认 ask | git_commit、task_stop、agent_cancel、screenshot、cron_create、cron_delete、全部 mcp__* |
| 无条件 allow | enter_plan_mode、ask_user |
| 现有决策链 | bash、powershell、agent（含后台） |

### 4.4 明确不做

LSP（暂缓）、Worktree（暂缓）、伪终端、TodoWrite（任务覆盖）、ToolSearch（工具少无收益）、Sleep/Proactive/Brief、ConfigTool、SendMessage/Team/swarm、图片处理全套、REPL。

## 5. 实施阶段与验收

| 阶段 | 内容 | 工期 | 状态 | 验收 |
|---|---|---|---|---|
| 0 范式层 | ToolDef 统一（✅）+ 6 字段扩展（✅）+ registry 门控 + 权限 getPath/isReadOnly + 输出落盘 | 0.5-1 天 | ✅ 完成（2026-08-04） | lint/tsc/verify-tools 全绿 |
| 1 升级现有 | 10 个现有工具参数对齐 + mtime 校验 + 只读放行 + 落盘 | 2-3 天 | ✅ 完成（2026-08-04） | test.js 101/0、verify-tools.js 98/0、lint + 三 tsc 全绿 |
| 2 新增基础 | git 4 + notebook_edit + screenshot | 1.5-2 天 | ✅ 完成（2026-08-04） | test.js 108/0、verify-tools.js 141/0、lint + 三 tsc 全绿 |
| 3 工作流 | 任务 5 + agent 后台化 + cron 3 + ask_user | 3-4 天 | ✅ 完成（2026-08-04） | test.js 118/0、verify-tools.js 214/0、lint + 三 tsc 全绿 |
| 4 生态 | MCP stdio + 动态注册 + 管理 UI + .moe/mcp.json | 3-5 天 | ✅ 完成（2026-08-04） | test.js 225/0、verify-tools.js 236/0、lint + 三 tsc 全绿 |

每个新工具统一过 5 联动点（权限链/FLAGS/子代理白名单/plan 只读集/llm schema 序列化）+ verify-tools 用例。

## 6. 已定取舍（分析结论）

- **ask_user 本期做**：与现有权限弹窗机制同构（wait/respond + 60s 超时回退），复用成本约 1 天；GUI 形态下反问交互价值高；用 prompt 约束滥用
- **git_commit 默认 ask + 记忆放行**：对齐 CC 只读放行/写默认弹窗的成熟范式；误提交密钥是真实事故；复用现有"记住我的选择"机制，零新设计
- **cron/agent 后台权限**：cron 落盘+调度默认 ask；agent 后台保持现有 fail-closed 钩子

## 7. 执行日志

- 2026-08-04：阶段 0 第 1 项「统一 ToolDef」完成——`types.ts` 唯一来源，`workspace.ts` re-export 兼容，`llm.ts` 直连；双 tsc + lint 全绿
- 2026-08-04：阶段 0 第 2 项「ToolDef 扩展」完成——新增 6 字段 + 4 分类元数据（validateInput/isReadOnly/isDestructive/getPath/isEnabled/maxResultSizeChars + category/planSafe/needsWorkspace/visualInput）；双 tsc + lint 全绿
- 2026-08-04：阶段 0 第 3-6 项完成（registry 注册表门控 / permissions 元数据合并 + getPath + isReadOnly 自动放行 / pipeline 大输出落盘 / verify-tools [14] 段 + test [22] 段）；验收：lint 0、双 tsc 0、test.js 95 通过、verify-tools.js 83 通过（[10] 段改为网络离线宽容）。**阶段 0 完成，进入阶段 1**
- 2026-08-04：**阶段 1 完成**（10 个工具升级）——read_file 多模态（图片 data URL ≤5MB / PDF 零依赖 zlib 文本流 / ipynb→markdown / offset/limit/pages / 超 100KB 抛错）；write_file/edit_file 输出侧行级 diff（新增 tools/diff.ts LCS 实现）；edit_file 必须先 read + mtime/size 双指纹陈旧拒绝 + replace_all；glob path 已有；grep 补 -A/-B/-C/context/offset/type（rg 透传 + JS 兜底 TYPE_GLOBS）；bash/powershell 重构共享 runShell + description/run_in_background（后台 job 落盘 tmp + 上限 3）+ isReadOnlyCommand 只读判定（权限引擎自动放行）+ maxResultSizeChars=50KB + powershell isEnabled 仅 Windows；web_fetch prompt 必填；web_search allowed/blocked_domains 过滤；agent model/name/run_in_background 真后台（BgAgentRecord 管理器 + 并发 3）；registry getAllTools 默认取全局工作区（修复 needsWorkspace 门控下调用 Unknown tool 的 bug）；verify-tools [15] 段 15 断言 + test [23] 段 7 断言。验收：test.js 101 通过 0 失败、verify-tools.js 98 通过 0 失败、lint 0、backend/frontend/electron 三 tsc 全 0。**进入阶段 2**
- 2026-08-04：**阶段 2 完成**（新增 6 工具）——git_status/git_diff(含 staged/path)/git_log(limit≤50)/git_commit(message+paths，spawn 参数数组防注入，readonly+planSafe，commit 默认 ask 由决策链兜底)；notebook_edit（replace/insert/delete，cell_id 支持 id/序号，code cell 删除拒绝，SAFE_FILE_TOOLS 并入工作区内 allow）；screenshot（无 url=Windows CopyFromScreen 主屏 PNG，有 url=Edge/Chrome headless，默认 ask）；ToolCategory 新增 'exec'；explore 子代理工具集加 git 三件套；verify-tools [16] 段 21 断言 + test [24] 段 7 断言（git 用临时仓库验证）。验收：test.js 108/0、verify-tools.js 141/0、lint 0、三 tsc 0。**进入阶段 3**
- 2026-08-04：**阶段 3 完成**（新增 11 工具）——tasks.ts（TaskStore 落盘 ~/.moe-agent/tasks.json，task_create/get/list/update/stop，create/task_update 入 SAFE_FILE_TOOLS 工作区内 allow，stop 默认 ask）；cron.ts（5 段 cron 解析器 fieldMatch/cronMatches + CronStore + 调度器 scanDueJobs/startCronScheduler，cron_create/list/delete，create 默认 ask，executor 由 chat.ts 注入→后台 runTurn）；ask-user.ts（复用权限 wait/respond，PermissionManager 新增 broadcastRequest/setExternalOnRequest 通道，questions 1-4 校验，无条件 allow 入 SAFE/READONLY）；agent-tool.ts 新增 agent_get_status（readonly+planSafe）/agent_cancel（ask，消费阶段 1 的 BgAgentRecord）；chat.ts 装配 cron executor + externalOnRequest，registry 注册全部 26 个静态工具；verify-tools [17] 段 20 断言 + test [25] 段 10 断言（工厂注入 tmp store 全链路 + cron @once 触发一次 + ask_user 快速失败）。验收：test.js 118/0、verify-tools.js 214/0、lint 0、三 tsc 0。**进入阶段 4**
- 2026-08-04：**阶段 4 完成**（MCP + 管理 UI）——mcp-client.ts（JSON-RPC 2.0 over stdio newline 帧，initialize 握手 + 请求超时 + stderr 尾巴 + 断连 rejectAll）；mcp.ts（配置加载 .moe/mcp.json 优先、回退 ~/.moe-agent/mcp.json；ensureMcp 幂等异步装配；registerServerTools 动态注册 mcp__服务器名__工具名，inputSchema→parameters 直映射，一律默认 ask（不入安全集），子代理不可见（agent-tool subTools 过滤 category 'mcp'）；静态 mcp_list_resources/mcp_read_resource；unregisterTool + resetMcpForTest 反注册清理；waitForMcpTools 轮询；getMcpStatus 快照）；chat.ts setWorkspace 后非阻塞 ensureMcp；router GET /api/mcp/status + api.ts fetchMcpStatus + 设置面板新增 MCP tab（McpTab.tsx 显示配置路径/连接状态/动态工具）；backend/scripts/mock-mcp-server.js 端到端 mock（initialize/tools/list(echo+add)/tools/call/resources/list/read）；verify-tools [18] 段 13 断言 + test [26] 段 8 断言（修复 test.ts 误用 workspace 同步 executeToolCall → registry 异步版，旧 list_files 测试改用 syncExec）；工具总数 28（26 静态 + 2 MCP 静态）。验收：test.js 225 通过 0 失败、verify-tools.js 236 通过 0 失败、lint 0、三 tsc 0。**5 个阶段全部完成**
- 2026-08-05：**测试产物清理 + 文档同步**——检测项目根残留的测试生成文件（`_globtest3.log`/`_verify_test.txt`/`_verify_l1.txt`/`_verify_nb.ipynb`/`_verify_px.png`/`.verify/`），均为未被代码引用、未被 git 跟踪的孤儿文件。根因排查发现 **Node v24 在 Windows 中文路径（`智能体`）下 `fs.rmSync` 静默失败**（不抛异常但不删除），导致 verify-tools.ts 的清理逻辑长期失效；`fs.unlinkSync`/`fs.rmdirSync` 不受影响。修复：verify-tools.ts 新增 `cleanPath()` 递归清理 helper（unlinkSync/rmdirSync 兜底）+ 预清理（防崩溃残留）+ 终态清理，替换全部 9 处 `fs.rmSync` 调用；`.gitignore` 增补 `_verify_*`/`.verify/` 兜底。同步更新 README.md：§2.2.1 Layer 反映元数据/落盘/后台化、§5.1 路由表 21→28 条（补 mcp/status + sessions resume/delete/import + permission(s)）、§6.5 断言数 190→461、§9 文件树补全 21 个 tool 文件 + verify-tools.ts、§10 已完成里程碑、新增 §11 内置工具集（31 工具清单 + 权限矩阵 + MCP 动态工具 + 明确不做）。`.workbuddy/`（外部工具开发笔记，非测试产物）保留待用户决定。验收：test.js 225/0、verify-tools.js 236/0、lint 0、三 tsc 0、运行后项目根零残留。
