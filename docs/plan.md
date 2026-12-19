# MOE 迭代计划：吸收 Claude Code + Pi 的优点

> 定位：个人日常桌面 AI 助手；约束：保持零框架、零依赖（不引入 Express/LangChain/SQLite）。
> 分三阶段：**阶段 0 兑现承诺（修死功能）→ 阶段 1 桌面助手体验 → 阶段 2 架构升级**。
> 每步完成后须同步更新 README（沿用项目文档同步策略）。
> **目录迁移说明（2026-12-19）**：应用源码、npm 工程与构建产物已迁入 `desktop/`。本文历史条目里的 `backend/...`、`electron/...`、`src/...`、`scripts/...`、`package.json` 等路径为迁移前相对仓库根的路径，现在请加 `desktop/` 前缀（如 `desktop/backend/chat.ts`）。

## 阶段 0：兑现承诺（修复死功能与虚报）

| # | 任务 | 借鉴来源 | 要点 | 难度 |
|---|---|---|---|---|
| T0.1 | Cron 调度器接线 | 自研修复 | daemon.ts 启动时调用 `startCronScheduler()`（backend/tools/cron.ts:140 零调用点）；setInterval 周期 `scanDueJobs()`；到期 job 经 chat.ts:277 已注入的 runTurn executor 后台执行 | 低 |
| T0.2 | 上下文压缩接线（4 步子步骤，见下，独立排期） | CC `src/services/compact/` | 循环内挂载点已存在（chat.ts:452-466 / :336-350、agent.ts:261-271），缺的是 compactor 构造点、配置通道与子代理链透传 | 中 |
| T0.3 | 崩溃恢复前端触发 | CC `/resume` | ChatPage.tsx 挂载时调 `getResumeStatus()`，有现场显示「恢复上次会话」条，点击发 `resume:true`（src/api.ts:126-148 缺调用端） | 低 |
| T0.4 | 测试与 CI 修正 | Pi check 体系 | 修正 README 断言数（461→实际 323）；pre-commit 补跑 verify-tools.js；package.json 加 `test` 脚本 | 低 |
| T0.5 | 死配置清理 | 自研 | `memory_turns` 后端读取生效；webSearch 引擎设置接线或删 UI 入口；权限模式 UI 切换（default/auto/bypass/plan 下拉，现零 UI 入口） | 中 |
| T0.6 | 资产与文档 | 自研 | 补 `resources/icon.png`；会话列表分页（memory.ts:121 硬上限 20）；`renameSession` 接线 UI；debug.log 过滤 IME 噪音；重建被删的 TURN-BASED-LOOP.md/plan.md 或修正引用 | 低 |

**验收**：`tsc --noEmit`（3 个 tsconfig）+ `eslint` + `test.js` 全绿；cron 到点执行、压缩事件可触发、崩溃后一键续跑。

### T0.2 子步骤（压缩接线，单独一个下午）

> 现状澄清：循环顶部压缩（chat.ts:452-466）、反应式 413 压缩（chat.ts:336-350）、子代理挂载点（agent.ts:261-271）、`ChatConfig.contextWindow/maybeCompact` 字段（chat.ts:39-43）、`resolveContextWindow()` 三层推导（compaction.ts:52-69）、`createCompactor()` 工厂（熔断/五段摘要/附件恢复）**均已存在**。缺：compactor 构造点、配置通道、子代理链透传。

| 子步 | 内容 | 验证 |
|---|---|---|
| T0.2a | **后端注入点**：daemon/路由层统一构造 compactor（按 `body.config` 的 provider/model/api_key，contextWindow 取显式值否则 `resolveContextWindow()` 自动推导），注入 streamChat；HTTP（http.ts:100-105）与 IPC（pipe.ts）共用 | `compact` 事件能触发；单测：低 contextWindow 配置跑流式会话 |
| T0.2b | **前端配置通道**：设置面板加「上下文窗口」（可选，空则自动推导），ChatPage 发送 `contextWindow`；IPC/HTTP 双通道透传验证 | 前端设值 → 后端收到 → 阈值生效 |
| T0.2c | **子代理链透传**：agent-tool.ts 与 cron subConfig（chat.ts:277）透传 `maybeCompact/contextWindow`（复用父 compactor 或独立实例） | 子代理长循环触发压缩事件 |
| T0.2d | **长会话压测**：低 contextWindow + 大量 `@file:` + 长工具输出跑 30+ 轮；验证熔断（3 次失败禁用）、附件恢复、`compact` 事件、摘要质量 | 压测记录 + 断言固化进 test.ts |

## 阶段 1：桌面助手体验（低难度高收益）

| # | 任务 | 借鉴来源 | 要点 | 难度 |
|---|---|---|---|---|
| T1.1 | 大工具结果落盘留指针 | CC `src/utils/toolResultStorage.ts` | 超阈值（50k 字符）tool_result 写盘，上下文留 `<persisted-output>` 标记 + 预览 + hasMore，模型按需 Read 回 | 低 |
| T1.2 | 会话级成本追踪 | CC `src/cost-tracker.ts` + `utils/modelCost.ts` | 内存计数器 + 按模型拆分（input/output/cache）+ 会话持久化（lastSessionId 匹配才恢复不串号）；Electron 面板展示 | 低 |
| T1.3 | Post-sampling Hook 机制 | CC `src/utils/hooks/postSamplingHooks.ts` | 每轮采样后注册回调，后台副动作（记忆提取/摘要/成本）从主循环解耦——后续后台特性地基 | 低 |
| T1.4 | 上下文可视化面板 | CC `src/utils/contextAnalysis.ts` + `/context` | 按 block 类型统计 token（toolRequests/toolResults/重复读文件），UI 彩色网格/图表 | 低 |
| T1.5 | 会话历史全文搜索 | Pi FTS5（降级零依赖） | JSONL 追加存储 + 内存倒排索引 + 懒加载读头尾（CC `readHeadAndTail`） | 中 |
| T1.6 | 技能模型主动调用 | CC `src/tools/SkillTool/SkillTool.ts` | MOE 已有 skills 加载，缺 SkillTool：只注入 frontmatter 摘要、调用时全文、子代理 fork 执行并注入 allowed-tools | 中 |

## 阶段 2：架构升级（中高难度）

| # | 任务 | 借鉴来源 | 要点 | 难度 |
|---|---|---|---|---|
| T2.1 | 文件式持久记忆 + 选择性召回 | CC `src/memdir/` + `findRelevantMemories.ts` | MEMORY.md 索引（200 行/25KB 上限）+ 单文件单记忆 + 查询时 LLM 从清单选 ≤5 条注入 | 中 |
| T2.2 | 三层压缩升级 | CC `src/services/compact/` | 现有 compaction.ts 单层 → microCompact（每轮丢旧工具结果）+ autoCompact（余量阈值 + 3 次失败熔断）+ 压缩后重注入（最近文件/技能带 token 预算） | 高 |
| T2.3 | 权限规则引擎 | CC `src/utils/permissions/` | 三桶（allow/deny/ask）× 多来源分层 + `Tool:ruleContent` 可持久化规则 + denialTracking 连续拒绝降级；配合 T0.5 UI | 中 |
| T2.4 | Forked Agent 后台任务 | CC `src/utils/forkedAgent.ts` | runForkedAgent + cache-safe 参数（工具只拒绝不裁剪，保 prompt cache 命中）——记忆/摘要/技能统一后台底座 | 中 |
| T2.5 | JSONL 会话存储 + 懒加载恢复 | CC `src/utils/sessionStorage.ts` | append-only JSONL、progress 消息不入链防分叉、大文件只读头尾、恢复联动成本/权限模式 | 中 |
| T2.6 | 计划落盘 + 语义权限预授权 | CC `utils/plans.ts` + `ExitPlanModeV2Tool` | plan 升级为磁盘资产（可编辑/恢复/续传）+ `allowedPrompts` 类级预授权 + 压缩后计划重注入 | 中 |


### T2.2 子步骤（三层压缩升级：修接线 + 补测试）

> 现状澄清（2026-08-06 探查）：核心代码已实现——`compaction.ts` 内 `microCompact()`（保留最近 4 组 tool_result，其余换 `[Truncated: ...]` 占位）、`buildInjection()`（plan 4K / files 8K / skills 2K 预算拼装）、三层编排（maybeCompact 内 needAuto/needMicro 分支 + auto 内部 microCompact 预减负）、阈值常量（50% micro / 80% auto）、`CompactorOptions.getRecentFiles/getActiveSkills` 字段、`CompactionResult.tier` 字段均已就绪；`chat-config.ts` 透传三闭包；`chat.ts` 回填 `__getActiveSkillsForCompactor`（activeSkills）/`__getRecentFilesForCompactor`（history @file: 提取最近 5 个）。
>
> **缺口**：① 外层门限短路（chat.ts:589-591 / agent.ts:289 用 `tokens > window - 16K` ≈88-92%，高于 80% auto，致 50% micro 永不触发）；② 零测试覆盖（test.ts 无 T2.2 断言）；③ agent.ts:289 硬编码 16384；④ buildInjection 读文件用 process.cwd() 而非 workspace；⑤ micro 轮 saveSummary 写空串。
>
> 范围决策（用户 2026-08-06 确认）：修接线 + 补测试（核心逻辑不重写）。

| 子步 | 内容 | 验证 |
|---|---|---|
| T2.2a | **移除外层门限**：chat.ts:589-591 与 agent.ts:286-294 删除 `tokens > window - reserve` 判断行，保留 `maybeCompact && contextWindow` 存在性检查后直接调 maybeCompact（内部三层决策完整，返回 undefined 即无需压缩）；agent.ts 字面量 16384 随该行删除无需改常量；顺带清理 chat.ts 移除后不再使用的 CONTEXT_RESERVE_TOKENS import（若仅此处引用） | 50% 阈值的 micro 可触发 |
| T2.2b | **compact 事件加 tier 字段**：types.ts ChatEvent.compact + AgentEvent.compact_boundary + src/api.ts 三处加 `tier?: 'micro' \| 'auto'`；chat.ts:600 / agent.ts:293 发射点透传 `result.tier`；chat.ts:599 micro 轮跳过 saveSummary（`if (result.tier !== 'micro') saveSummary(...)`） | 事件 tier 正确透传；micro 不写空摘要文件 |
| T2.2c | **buildInjection workspace 修复**：buildInjection 加 `workspace?: string` 参数，文件解析按 workspace（回退 process.cwd()）；chat-config/compactor 透传 workspace | 相对路径按 workspace 解析 |
| T2.2d | **microCompact + buildInjection 单测**（[42] 段约 12 断言）：microCompact ≤4 组原样返回 / >4 组保留最近 4 组其余占位 / tool_call_id→name 反查 / 不修改原数组 / assistant tool_calls 保留；buildInjection 无重注入返回空 / plan 超 4K 截断 / files 超 8K 截断 + 读不到跳过 / skills 超 2K 截断 / 拼接顺序 / workspace 解析 | test.js 通过 |
| T2.2e | **三层编排 + 端到端测试**（[43] 段约 14 断言）：maybeCompact 40% 不触发 / 60% tier=micro / 85% tier=auto / MAX_SAFE_INTEGER 走 auto / auto 内部 microCompact 预减负 / 3 次失败熔断 disabled / ChatEvent.tier 透传 / micro 不调 saveSummary / 外层门限移除后 60% 端到端触发 micro / 413 反应式走 auto 重试成功 | test.js 通过 0 失败 |
| T2.2f | **文档同步**：README 上下文压缩章节更新三层说明 + 阈值 + 重注入预算 + tier 字段；plan.md 勾选 T2.2 + 修订记录追加 + 遗留问题 memory_mode 条目标注已解决（T2.1 已区分 basic/summary） | 文档与代码一致 |

**设计决策**（用户 2026-08-06 确认）：
- 外层门限：移除 token 判断（决策集中 maybeCompact 一处，避免阈值双地维护）
- micro 事件：复用 `compact` 事件加 `tier?: 'micro' | 'auto'` 字段（向后兼容，micro 轮 summary 空串）

## 阶段 3：远期候选
- 多窗口/后台会话观察（Pi `LiveSessionManager`：attach/detach/广播快照）
- evals 评测体系（Pi `packages/evals/`）
- 沙箱/容器化方案（Pi `containerization.md`）
- Coordinator 多代理编排（CC `src/coordinator/`）
- **T2.7 Plan Transaction 事务执行**（用户提议，T2.6 评审时单列）：执行前快照源文件 → 执行中暂存改动 → 执行后对话确认（同意落盘/不同意回滚）→ 已提交仍可回溯到执行前状态

## 执行顺序与验证
- **顺序**：T0.1→T0.3 让宣称功能真跑起来 → T0.4-T0.6 修复信任 → 阶段 1 按难度递增（每项独立可交付）→ 阶段 2 依赖 T1.3 hook 地基，T2.2 重工程放最后。
- **每步验证**：`npx tsc --noEmit -p tsconfig.json / backend/tsconfig.json / electron/tsconfig.json` + `npm run lint` + `npm run format:check` + `node dist/backend/test.js` + 对应新增测试。
- **提交**：Conventional Commits，遵循 pre-commit 纪律（lockfile 闸门、providers 一致性）。
- **文档同步**：功能完成后同步更新 README；本文件随计划执行更新状态（勾选完成项）。

## 执行状态

- [x] T0.1 Cron 调度器接线
- [x] T0.2a 后端 compactor 构造与注入点
- [x] T0.2b 前端 contextWindow 配置通道
- [x] T0.2c 子代理链透传（agent-tool / cron subConfig）
- [x] T0.2d 长会话压测 + 断言固化
- [x] T0.3 崩溃恢复前端触发
- [x] T0.4 测试与 CI 修正
- [x] T0.5 死配置清理
- [x] T0.6 资产与文档
- [x] T1.1 大工具结果落盘留指针
- [x] T1.2 会话级成本追踪
- [x] T1.3 Post-sampling Hook 机制
- [x] T1.4 上下文可视化面板
- [x] T1.5 会话历史全文搜索
- [x] T1.6 技能模型主动调用
- [x] T2.1 文件式持久记忆 + 选择性召回
- [x] T2.2 三层压缩升级
- [x] T2.3 权限规则引擎
- [x] T2.4 Forked Agent 后台任务
- [x] T2.5 JSONL 会话存储 + 懒加载恢复
- [x] T2.6 计划落盘 + 语义权限预授权

## 修订记录

> 每阶段完成后记录：改动内容、验证结果、遗留问题。随计划执行持续追加。

### 阶段 0（T0.1-T0.5，死功能修复与信任重建）

**T0.1 Cron 调度器接线**
- `backend/daemon.ts`：启动时调用 `startCronScheduler()`，cron 定时任务真正随应用启动。
- 验证：tsc 通过。

**T0.2 上下文压缩接线（T0.2a-d）**
- 新建 `backend/chat-config.ts`：`buildChatConfig(raw)` 统一装配 compactor（`maybeCompact` + `contextWindow`），缺 provider/model 时不注入（主链路不受影响）；`resolveContextWindow` 显式值 > 模型覆盖 > providers 目录 > 类别默认（anthropic 200K / 本地 32K / 其余 128K）。
- `http.ts` / `pipe.ts`：两处 `buildChatConfig(body.config)` 替换手工构造。
- `store.ts`：`AppConfig.contextWindow?: number`（留空自动推导）；`MemoryTab.tsx` 加「上下文窗口（token）」输入（min 1024，留空自动）。
- `agent-tool.ts` / `chat.ts`（agent 工具创建 + cron subConfig）/ `agent.ts`（TurnAgent）：透传 `maybeCompact/contextWindow`，子代理长循环复用父压缩器。
- 测试：test.ts 新增 [27] chat-config 装配（6 断言）、[28] 端到端压缩链路（6 断言）。[28] 含真实 413 反应式路径：预写 50 条×4000 字符历史 + `memory_mode:'on'` + contextWindow 100K → 首次 413 → 压缩摘要（replaced=30）→ 重试成功（3 次调用）。修复了最初「短消息无可压缩历史 → error 事件」的测试设计缺陷。
- 验证：`test.js` 237 通过 0 失败（曾因 PowerShell 5.1 重定向 GBK 转码将 ✗ 误读为 ✓，改用 `cmd /c` 原生重定向后确认真实结果）。

**T0.3 崩溃恢复前端触发**
- `ChatPage.tsx`：resume 恢复条 UI（恢复/丢弃）+ `sendMessage(text, {resume:true})`。
- 修复存量 TS 错误 `WindowChrome.tsx:81`（`WebkitAppRegion: 'no-drag'` 断言写法）。

**T0.4 测试与 CI 修正**
- `scripts/hooks/pre-commit`：补跑 `node dist/backend/verify-tools.js`。
- `package.json`：新增 `"test": "npm run build:backend && node dist/backend/test.js && node dist/backend/verify-tools.js"`。
- 更正探索报告误判：README 461 断言属实（test 225 + verify-tools 236）。

**T0.5 死配置清理**
- `memory_turns` 后端生效：`chat.ts` 历史加载后按最近 N 轮（user 消息切分）截取，默认 20。测试：test.ts 新增 [29]（2 断言，验证请求体仅含最近 2 轮 + 当前问题，更早轮次截断）。
- webSearch 死配置删除：`store.ts` 删 `webSearchEnabled/webSearchEngine/webSearchApiKey` 三字段（后端仅 DDG 实现、无引擎概念、零消费），`normalizeConfig` 剥离老配置残留字段；`ChatPage.tsx` 删 `web_search_enabled` 发送行。
- 权限模式 UI：`store.ts` 新增 `permissionMode`（default/auto/bypass/plan，默认 default）；`ChatPage` 发送 `permission_mode`；新建 `PermissionTab.tsx`（四段按钮组）+ `SettingsPanel.tsx` 注册「权限」tab。后端决策链本就完整（permissions.ts auto classifier / bypass / plan 只读集），零改动。
- 验证：`test.js` 239 通过 0 失败；`verify-tools.js` 236 通过 0 失败；三处 tsc --noEmit 通过。

**T0.6 资产与文档**
- `resources/icon.png`：新建 512×512 PNG（渐变圆角方块 + M 字），`electron/main.ts:154` 引用路径落地。
- 会话列表分页：`listSessions(limit=20, offset=0)`（limit≤0 返回全量）；`GET /api/sessions?limit&offset`；`api.ts fetchSessions(limit, offset)`；MemoryTab「加载更多」按钮。
- 会话重命名：`renameSession` 修复（newName 过 `sanitizeSessionId`、目标存在拒绝、返回新 id）；新增 `POST /api/sessions/rename`；`api.ts renameSession()`；MemoryTab 行内 ✎ 编辑（Enter 提交 / Esc 取消 / 失焦提交），重命名当前会话自动更新 sessionId。
- debug.log 处理：文件删除（内容为 Chromium/Sogou IME 警告，非项目代码产生，.gitignore 已忽略）；顺带修复真实 IME 缺陷——ChatPage Enter 发送加 `e.nativeEvent.isComposing` 检查（中文候选词确认不再误发送）。
- TURN-BASED-LOOP.md：工作树删除（未提交）→ `git checkout HEAD --` 恢复，511 行完好，18 处引用全部有效。
- 顺带：eslint 修复 `scripts/generate-providers.mjs` 的 29 个存量 no-undef 误报（`scripts/**` 补 Node globals）。
- 验证：`test.js` 248 通过 0 失败（新增 [30] 分页+重命名 8 断言）；`verify-tools.js` 236 通过 0 失败；三处 tsc --noEmit 通过；`npm run lint` 0 error（11 存量 warning）。

### 阶段 1（T1.1-T1.6，记忆能力补齐）

**T1.1 大工具结果落盘留指针**
- `backend/tools/pipeline.ts`：重写 `persistLargeOutput` → `persistToolResult(toolCallId, toolName, result)`，对齐 CC `toolResultStorage.ts`：
  - 落盘位置：工作区内 `.moe-agent/tool-results/`（read_file 可直接按相对路径读回）；无工作区回退 `os.tmpdir()/moe-persisted`。
  - 文件名按 `toolCallId` 命名：同一工具调用的重放（压缩/恢复）不重复写盘（mtime 不变，幂等），prompt cache 前缀稳定。
  - 指针格式 `<persisted-output>` 标记 + 全量字符数 + 保存路径 + 预览（前 2000 字符）+ `...[preview truncated]` 后缀。
  - 全局默认阈值 `DEFAULT_MAX_RESULT_SIZE_CHARS = 50_000`：未声明 `maxResultSizeChars` 的工具（read_file/grep/web_fetch 等）超限同样落盘，截断（truncate.ts spill）成为落盘失败时的兜底。
  - finalize 调用点传入 `toolCall.id`（pipeline.ts:181-186）；落盘失败回退原结果。
- 测试：test.ts [22] 段断言改 `<persisted-output>` 标记（verify-tools.ts 同步）；新增 [31] 段 6 断言——指针格式（标记/字符数/截断后缀）、工作区内相对路径、落盘文件为全量、同 toolCallId 幂等（mtime 不变）、未声明阈值默认 50k 触发、read_file 按指针读回。
- 验证：`test.js` 254 通过 0 失败；`verify-tools.js` 236 通过 0 失败；三处 tsc --noEmit 通过；lint 0 error（11 存量 warning）。

**T1.2 会话级成本追踪**
- 真实 usage 提取（根因修复）：`backend/models/llm.ts`——`LLMEvent.complete` 新增 `usage?: LLMUsage`；OpenAI 侧解析流式末尾顶层 `usage` 帧（兼容 `choices[0].usage`，含 `prompt_tokens_details.cached_tokens`）；Anthropic 侧解析 `message_delta.message.usage`（input/output/cache_creation/cache_read 四拆分）。
- 单价表与成本：新建 `backend/models/modelCost.ts`——主流模型每百万 token USD 单价（OpenAI/Anthropic/Google/DeepSeek/国产/xAI 30+ 项），精确匹配优先、按 key 长度降序前缀匹配（兼容日期后缀）；cacheRead 缺省 input×0.1、cacheWrite 缺省 input；未收录模型成本 0 但 tokens 照记。
- 会话级记账：`backend/models/usage.ts` 新增内存 Map（`recordSessionUsage` 累加 input/output/cache 拆分 + 实时成本 + requests），`loadSessionUsage` 恢复时校验 `usage.sessionId === 当前会话 id`，不匹配丢弃（防串号）。
- 持久化：`SessionFile.usage` 字段 + `saveSessionUsage` 落盘（读-改-写保留其余字段）；`saveMessages` 结构化重写透传 usage（修 memory.ts:74-83 透传陷阱）；`renameSession` 改名后同步 `usage.sessionId`（用量跟随会话，改名不清零）；`listSessions` 返回 `SessionInfo.usage`（total_tokens/cost_usd 等摘要字段）。
- 主链路接线：`chat.ts`——每轮 `complete` 收真实 usage 记账（error 分支按产出字符估算兜底）；收尾（正常/错误/中止）统一落盘；`done` 事件携带 `usage` 摘要（`ChatEvent.done.usage`）。
- 前端展示：`src/api.ts` 加 `SessionUsageSummary` 类型 + `formatCost/formatTokens`；ChatPage 消息列表底部显示"本次会话已用 N tokens · $X（模型）"，切换会话清零；MemoryTab 会话行显示 tok 数 + 成本。
- 测试：test.ts 新增 [32] 段 14 断言——OpenAI 顶层 usage 帧提取（含 cached_tokens）、Anthropic message_delta 提取（cache 读写拆分）、同会话累加、成本精确数值断言、未知模型成本 0、落盘/恢复/防串号（sessionId 不匹配丢弃）、saveMessages 透传、改名 usage.sessionId 跟随、端到端 done.usage（真实值非字符估算）。
- 验证：`test.js` 268 通过 0 失败；`verify-tools.js` 236 通过 0 失败；三处 tsc --noEmit 通过；lint 0 error（11 存量 warning）。

**T1.3 Post-sampling Hook 机制**
- 新建 `backend/hooks/postSamplingHooks.ts`（对齐 CC `src/utils/hooks/postSamplingHooks.ts`）：模块级注册表（`registerPostSamplingHook` / `getPostSamplingHooks` / `clearPostSamplingHooks`，注册模式对齐 cron `setCronExecutor`）；`runPostSamplingHooks(ctx, signal)` 按注册序执行全部 hook，每 hook 独立 try/catch + `Promise.allSettled`——任何 hook 失败仅告警，不影响主循环与其他 hook。
- `types.ts`：新增 `PostSamplingHookContext`（sessionId/model/messages/assistantMessage/stopReason/usage/turnCount）与 `PostSamplingHook` 类型。
- 挂载点（每次 LLM 采样完成的精确位置）：`chat.ts` streamAssistant 的 complete 分支（含 413 反应式重试轮与 length 恢复轮在内的所有采样均触发，ctx 带 finalSessionId/真实 usage）；`agent.ts` streamOnce 的 complete 分支（子代理/cron 链路同样生效，ctx 无 sessionId 由 hook 自行区分）。
- 轮计数提升：`turnCount` 从 try 块内移到 streamChat 主体（闭包可见，hook ctx 使用）。
- 测试：test.ts 新增 [33] 段 7 断言——注册表初始为空、按注册序执行且抛错 hook 错误隔离、streamChat 单轮采样恰好触发 1 次（ctx 全字段真实值：sessionId/model/stopReason/turnCount/content/usage）、工具调用轮与完成轮各触发 1 次（共 2 次采样、轮序正确）、TurnAgent 链路触发。
- 修复测试自清理：streamChat memory_mode:'on' 的测试会写真实会话目录，[33] 段补会话文件清理（此前残留污染了 [30] 分页断言，根源为多轮运行残留叠加）。
- 验证：`test.js` 275 通过 0 失败；`verify-tools.js` 236 通过 0 失败；三处 tsc --noEmit 通过；lint 0 error（11 存量 warning）。

**T1.4 上下文可视化面板**
- 新建 `src/utils/contextAnalysis.ts`（对齐 CC contextAnalysis）：`analyzeContext(messages)` 纯函数——按 block 类型统计 token（用户输入/助手回复/工具调用参数/工具结果，镜像后端 estimateTokens 的 chars/4）、工具明细聚合（次数/参数 token/结果 token/失败数）、重复读文件检测（read_file 按 path 分组，≥2 次即警示并计重复 token）。
- 新建 `src/components/settings/ContextTab.tsx`：总 token vs 上下文窗口占比条（≥90% 红 / ≥70% 橙 / accent 配色惯例）、四格 block 网格、工具明细列表、重复读文件警示列表（红框）。
- `store.ts`：Message 类型扩展可选 `tool_calls`/`tool_call_id` 字段（后端 ChatMessage 索引签名原样透传的中断会话数据，前端统计时兼容）；role 放宽为 string。
- SettingsPanel 注册「上下文」tab（7 tab：模型/角色/记忆/权限/技能/MCP/上下文）。
- 数据源说明：当前会话流式期间采集的 `tools[]`（实时）+ 历史透传 `tool_calls`/role:'tool' 消息；正常完成的会话 reload 后工具痕迹以磁盘存档为准（已知限制，chat.ts:641-648 只存 user/assistant 文本，工具痕迹仅中断/报错会话落盘——留待 T2.5 JSONL 会话存储一并解决）。
- 验证：esbuild 单文件冒烟——block/tools/repeatReads/total 全维度数值断言通过（10/100/12/61/183 等）；三处 tsc --noEmit 通过；lint 0 error（回落到 11 存量 warning，analyzeContext 移出组件文件消除 react-refresh warning）。

**T1.5 会话历史全文搜索**
- 新建 `backend/store/search.ts`：零依赖降级自 Pi FTS5 方案——**懒加载倒排索引**（每个会话文件首搜时构建 {mtime, text} 缓存，mtime 变化自动失效重建，无需主动清理）+ **子串匹配**（中文无空格分词，直接 indexOf，大小写不敏感）。
- 全 turns 覆盖：结构化会话（Layer 9 {turns, activeTurn}）合并所有 turns + 崩溃现场 activeTurn 的消息，**不能只取最后一条 turn**（normalizeSessionMessages 的陷阱）。
- 搜索文本 = 消息 content + tool_calls 工具名/参数（工具痕迹也可搜）；返回命中片段（关键词前后 40/100 字符窗口 + 省略号 + 换行折叠）、turnCount、matchCount。
- 健壮性：损坏/空文件跳过不抛错；query <2 字符返回空（避免噪声）；limit 截断按 mtime 倒序。
- REST：`GET /api/search?q=&limit=`（router.ts）；memory.ts 导出 normalizeSessionMessages 供复用（本轮实际改为 search.ts 内自实现 collectAllMessages）。
- 前端：api.ts `searchSessions()` + SearchHit 类型；MemoryTab「历史会话」上方加搜索框——≥2 字符实时请求，结果列表（会话 id、轮数/命中数/时间、snippet 片段），点击即切换会话；清空输入恢复会话列表。
- 验证：`test.js` 290 通过 0 失败（[34] 段 15 断言：中英文命中/大小写不敏感/全 turns 覆盖/turnCount/matchCount=3/单字符与空白忽略/无命中/limit/损坏文件跳过/mtime 失效重建/REST 端点/单字符 REST）；`verify-tools.js` 236 通过 0 失败；三处 tsc --noEmit 通过；lint 0 error（11 存量 warning）。

**T1.6 技能模型主动调用**
- 新建 `backend/tools/skill-tool.ts`（CC SkillTool 模式）：每个技能注册为 `skill_<name>` 工具——**描述只含 frontmatter 摘要**，`validateInput` 拒绝缺 task 的调用；`invoke` 时 fork 子代理（TurnAgent）：systemPrompt = 技能 instructions 全文 + 执行约束，tools = allowed-tools 过滤后的工具集（剔除不存在的工具名 + `skill_*` 防递归 fork），模型优先用技能 frontmatter 的 model。
- LLM 配置注入：chat.ts streamChat 开流前 + agent.ts TurnAgent 构造时 `setSkillLLMConfig()`（子代理/cron/daemon 链路复用同一 provider/api_key/model 族）。
- 懒同步注册：registry.getAllTools 前 `syncSkillTools()`——目录 mtime 未变零开销，变化则按目录重建注册表（`_registeredByDir` 按目录管理，多目录互不覆盖）；测试可注入临时技能目录（`syncSkillTools(dir, force)`）。
- **修复既有缺陷**：runTurn 此前从未把 systemPrompt 注入消息（TurnAgent/子代理链路全都没带 system 消息）——现在 loop 开头前置注入，已有 system（chat 链路）不重复。
- **循环依赖处理**：registry→skill-tool→agent 环，skill-tool 对 TurnAgent 用动态 import（运行时加载，模块加载期无环）。
- buildSystemPrompt 改造：激活技能只注入摘要（description）+ 指引调用 skill_ 工具，instructions 全文不再常驻系统提示（省上下文，按需加载）。
- 验证：`test.js` 303 通过 0 失败（[35] 段 13 断言：注册/摘要描述/缺 task/缺 LLM 配置报错/system 摘要注入/全链路 fork 子代理返回/mock LLM 请求体校验全文与工具过滤/递归防护/目录懒同步/测试技能清理；[13][25] 段 system 注入断言更新）；`verify-tools.js` 236 通过 0 失败（[2] 描述行数断言改为 28+技能数动态公式）；三处 tsc --noEmit 通过；lint 0 error（11 存量 warning）。

**阶段 1（T1.1-T1.6）完成**：大工具落盘留指针 → 会话级成本追踪 → Post-sampling Hook → 上下文可视化 → 会话全文搜索 → 技能主动调用。全部验证通过：`test.js` 303、`verify-tools.js` 236、三处 tsc、lint 0 error。

**T2.1 文件式持久记忆 + 选择性召回**
- 新建 `backend/store/memdir.ts`（CC src/memdir/ 降级）：`~/.moe-agent/memdir/`——`MEMORY.md` 索引（200 行 / 25KB 上限，超限裁最旧）+ 单文件单记忆（`m<n>.md` 自增编号，含标题/时间/标签 frontmatter 风格头）。
- 索引行格式：`- [标题] | 标签 | 摘要 | ISO时间 | 文件名`；损坏/缺失容错返回空。
- 工具（registry 注册，verify-tools 31 工具）：`remember {title, content, tags?}` 写记忆、`forget {title|filename}` 删记忆、`memories` 列清单（planSafe 只读）——模型可主动持久化。
- **选择性召回**：`recallMemories(query, llmCfg, signal)`——独立 LLM 调用（无 system 注入、temperature 0、≤256 tokens、不递归）从索引清单选 ≤5 条（JSON 文件名数组，严格 `m\d+\.md` 校验）；失败/非 JSON 降级空数组不阻塞主流程。
- streamChat 挂载：`memory_mode='summary'` 时召回选中记忆全文注入 system（`## 记忆库（自动召回）` 段）；`'basic'` 不召回（只保留历史轮次）——**T2.1 正式区分 basic/summary 两档**。
- 路径穿越防护：readMemoryText 文件名净化 `[^A-Za-z0-9._-]`。
- 验证：`test.js` 324 通过 0 失败（[36] 段 22 断言：写入/索引格式/上限 200 行/25KB/删除（标题+文件名）/净化/工具层/召回选中/检索器 prompt 无 system/拼接/失败降级/summary 注入/basic 不注入）；`verify-tools.js` 252 通过 0 失败（31 工具 + 描述含 remember）；三处 tsc；lint 0 error。

**T2.3 权限规则引擎**
- `backend/permissions.ts` 扩展：Rule 增加 `ruleContent?`（规则说明）+ `source?: 'manual' | 'auto-deny'`（规则来源分层）；`rememberRule` 接受可选 ruleContent 参数并标记手动来源。
- **denialTracking 自动降级**：`trackDenialByPattern(tool, pattern)`——同一 tool|pattern 连续拒绝达 `DENY_TRACK_THRESHOLD = 3` 自动落 deny 规则（ruleContent='连续拒绝 N 次自动降级（denialTracking）'，source='auto-deny'），此后同模式不再弹窗；已有 deny 规则时直接返回 true 不重复计数；`trackApprovalByPattern` 中断计数；`getDenialCount` 供查询。
- **三桶排序**：ruleHit 按 `deny > allow > ask` 决策优先（同 tool+pattern 多规则时 deny 桶压过 allow/ask），同桶内按 lastUsed 倒序——修复旧逻辑"后写入的规则覆盖先写入"的隐患。
- respond() 全链路接线：弹窗拒绝/放行经由请求时登记的 toolName+pattern（与 rememberRule 同源）走 denialTracking/计数复位；REST 已有 `GET /api/permissions` + `POST /api/permission`（规则列表返回含 source/ruleContent）。
- 前端 `PermissionTab.tsx`：新增持久化规则列表（fetch /api/permissions）——决策色点（绿 allow/红 deny/黄 ask）+ tool/pattern 行 + 手动/自动来源徽标 + ruleContent 说明，deny 桶视觉优先。
- 验证：`test.js` 349 通过 0 失败（[37] 段 25 断言：阈值/降级生成/不重复写/中断计数/三桶 deny 压 allow/ruleContent+source 持久化/弹窗路径 3 次拒绝降级/REST 返回）；`verify-tools.js` 252 通过 0 失败（T2.3 不新增工具）；三处 tsc --noEmit；lint 0 error（11 存量 warning）；esbuild 冒烟 BUILD OK。

**T2.4 Forked Agent 统一后台底座**
- 新建 `backend/forked-agent.ts`（CC src/utils/forkedAgent.ts 降级）：`runForkedAgent(opts, prompt, signal)`——Fork 独立 agent 循环返回完整消息序列。**cache-safe 原则**：子代理/技能 fork 的 tools 数组与父会话完全一致（不裁剪工具 schema → 工具段前缀一致保 prompt cache 命中），授权边界用「拒绝」实现而非「移除」。
- 拒绝式授权（beforeToolCall fail-closed，无弹窗避免嵌套死锁）：`allowedToolNames` 声明白名单（缺省放行全部）、`excludedToolNames` 精确名单、`excludedToolPrefixes` 前缀名单（skill_* 防递归、mcp__* 子代理隐藏）、危险命令/路径越界内置硬规则。
- **pipeline.ts 修复**：deny 结果消息补充原因（`Permission denied for <tool>: <reason>`），模型能看到为何被拒并改道。
- **skill-tool.ts 重构**：技能子代理改走 runForkedAgent——tools 全量透传（getAllTools() 与主会话同序），allowed-tools 声明白名单 + skill_* 前缀运行时拒绝（不再裁剪 schema）。
- **agent-tool.ts 重构**：子代理（前台 + run_in_background 后台）统一走 runForkedAgent——父工具集全量透传 + 类型白名单 + mcp 前缀拒绝；buildSubAgentHook 移除（底座内置）。
- 验证：`test.js` 356 通过 0 失败（[35] 断言更新为请求体 tools 与主会话完全一致——cache-safe 关键断言；[38] 段 10 断言：systemPrompt 注入/全量透传/结论返回/白名单拒绝（含原因）/拒绝后正常完成/skill_ 前缀拒绝/危险命令拒绝）；`verify-tools.js` 252；三处 tsc；lint 0 error。

**T2.5 JSONL 会话存储 + 懒加载恢复**
- **工具痕迹落盘（T1.4 已知限制根源修复）**：`chat.ts` 收尾原本调用 `saveMessages`，其 JSONL 分支是**原子重写**——把 `saveTurn` 刚 append 的 turn 事件（含完整 tool_calls/tool_result）覆盖成单条 `n=1` 且只含 user/assistant 文本，工具痕迹丢失（plan.md L167-168 点名限制）。T2.5 删除收尾 `saveMessages` 调用，让 `saveTurn` 的 append-only turn 事件保留为唯一真相来源；`saveMessages` 仍保留为"全量替换"工具，仅用于导入（router.ts）/ 压缩（applyCompression）场景。
- **system 不入 turn 事件**：`finishTurn` 过滤首条 system 消息（system 每次由 streamChat 重建，不进 turn 事件）；`saveActiveTurn` 仍存完整 messages（含 system）供崩溃恢复（resume 路径用 activeTurn.messages 作 messages 基座，不再加 system）。下次 `loadMessages` 返回最后一条 turn 的 messages（user/assistant/tool_calls/tool_result，不含 system），streamChat 重建 system 注入——避免重复 system。
- **permissionMode 持久化（恢复联动）**：`store/session.ts` 加 `permission` 事件类型 + `SessionFile.permissionMode` + `SessionMeta.permissionMode` + `savePermissionMode()`。`replayJsonl`/`readSessionMeta`（懒加载尾部块）均解析 permission 事件（取最后一条）。`chat.ts` 开头始终 `savePermissionMode(finalSessionId, effectivePermissionMode)`；**resume 联动**：`config.resume` 时从会话文件读 `permissionMode` 覆盖 `config.permission_mode`（保持原会话权限模式，不依赖前端状态），与 usage 恢复同属"恢复联动"。
- 测试：test.ts 新增 [40] 段 8 断言——savePermissionMode 重放取最后一条 + readSessionMeta 返回 permissionMode、streamChat 工具调用轮后 loadMessages 含 role=tool + assistant tool_calls（工具痕迹落盘）+ turn 事件不含 system + streamChat 写入 permission 事件、resume 联动（预置 auto + 前端传 default → 后端用 auto 恢复）。
- 验证：`test.js` 379 通过 0 失败；`verify-tools.js` 252 通过 0 失败；三处 tsc --noEmit 通过；lint 0 error（11 存量 warning）。

**T2.6 计划落盘 + 语义权限预授权**
- **plan 升级为磁盘资产**：`tools/plan-mode.ts` `PlanModeState` 新增 `planFile?` / `planContent?` 两字段；`savePlanFile` 写盘后同步回写（避免压缩器重注入时每次重读盘）；新增 `loadPlanFile(sessionId, dir?)` 按文件名末尾序号取最新 plan（如 `<sid>-3.md`），损坏/缺文件返回 null。
- **resume 联动**：`getSessionPlanState` 接受 `opts.resume=true` 时调 `loadPlanFile` 恢复 `planFile/planContent`（**active 不恢复**，避免 daemon 崩溃重启后误入只读模式）；非 resume 不读盘。
- **allowedPrompts 类级预授权**：`exit_plan_mode` 参数 schema 新增 `allowedPrompts: string[]`（格式 `"Tool:pattern"`，与 `permissions.patternForTool` 对齐，如 `"Bash:npm install*"` / `"write_file:src/*"`）；新增 `parseAllowedPrompts()` 解析（跳过空/缺冒号/缺段项）。`PlanModeAdapter` 加 `rememberPlanRules?()`，`defaultPlanAdapter` 接受可选 `permissionManager` 注入实现——exit 通过后批量写 allow 规则 `source:'plan'`、`ruleContent:'Plan approved: <file>'`，**先 `clearPlanRules()` 再写**（防多次 exit_plan_mode 累积）。
- **会话级生命周期**：`permissions.ts` `Rule.source` 扩展 `'plan'` 枚举值；`rememberRule` 加 source 参数；新增 `clearPlanRules()` 一次性清空 + 失效缓存。`releasePlanState(sid, manager?)` 在 DELETE `/api/sessions` 调用点同步清空本会话 plan 规则（会话级 allowedPrompts 不跨会话残留）。
- **压缩后计划重注入**：`store/compaction.ts` `CompactorOptions` 加 `getActivePlan?: () => { content, file } | null`；`maybeCompact` 输出末尾追加 `## Active plan (re-injected after compaction)` 段（与 attachments 合并到一条 user 消息控制 token 预算），含原文 + 文件路径。根因：长实现任务 plan 在前几轮被压成摘要后丢失，模型偏离原批准方案。`chat-config.ts` 透传（用延迟闭包 `config.__getActivePlanForCompactor`，因压缩器装配时 planState 尚未创建）；`chat.ts` 装配 planState 后回填该闭包从 `planState.planContent` 读取最新值。
- 测试：test.ts 新增 [41] 段 22 断言——savePlanFile 回写 + 多次写盘序号递增、loadPlanFile 取最新 + 无文件返回 null、resume 联动（恢复 planFile/planContent 但 active=false）+ 非 resume 不读盘、parseAllowedPrompts 解析与无效项跳过、exit_plan_mode 携带 allowedPrompts → 批量写 source:plan allow 规则 + ruleContent 标注、二次 exit 清空上一批不累积、clearPlanRules 返回清除条数 + 缓存失效、releasePlanState 联动清空规则 + 删除内存 state、压缩后 plan 重注入（末尾追加 ## Active plan 段含原文与路径）。
- 验证：`test.js` 413 通过 0 失败；`verify-tools.js` 252 通过 0 失败；三处 tsc --noEmit 通过；lint 0 error（11 存量 warning）。
- 范围决策：用户在评审时提出「对话式事务回溯」（执行前快照源文件 → 执行后对话确认 → 同意落盘/不同意回滚 → 已提交可回溯）——超出 T2.6 原范围，已单列为 **T2.7 Plan Transaction 事务执行**（阶段 3 候选）。

### T2.2 三层压缩升级（修接线 + 补测试 + 熔断修复）

**T2.2a 移除外层门限**：`chat.ts:589-591` 与 `agent.ts:286-294` 删除 `tokens > window - 16K` 判断，保留 `maybeCompact && contextWindow` 存在性检查后直接调 `maybeCompact`——三层决策集中 `maybeCompact` 内部（50% micro / 80% auto），返回 undefined 即无需压缩。`agent.ts` 字面量 16384 随该行删除无需改常量。

**T2.2b compact 事件加 tier 字段**：`types.ts` `ChatEvent.compact` + `AgentEvent.compact_boundary` + `src/api.ts` 三处加 `tier?: 'micro' | 'auto'`；`chat.ts:601` / `agent.ts:292` 发射点透传 `result.tier`；`chat.ts:600` micro 轮跳过 `saveSummary`（`if (result.tier !== 'micro') saveSummary(...)`）——micro 无摘要不写空摘要文件。

**T2.2c buildInjection workspace 修复**：`buildInjection` 加 `workspace?: string` 参数，文件解析按 `workspace`（回退 `process.cwd()`）；`chat-config.ts` / compactor 透传 workspace。

**T2.2d microCompact + buildInjection 单测**（test.ts [42] 段，16 断言）：microCompact ≤4 组原样返回 / >4 组保留最近 4 组其余占位（含 tool name + chars 数）/ 不修改原数组（纯函数）/ assistant tool_calls 保留；buildInjection 无重注入返回空 / plan 超 4K 截断 + 含文件路径 / files 读不到跳过 + 按 workspace 读到内容 + 超 8K 截断 / skills 超 2K 截断 / 拼接顺序 `attachments < plan < skills`。

**T2.2e 三层编排 + 端到端测试**（test.ts [43] 段，原 14 断言）：maybeCompact 40% 不触发 / 60% tier=micro（replaced=2，summary 空串）/ 85% tier=auto（LLM 摘要）/ MAX_SAFE_INTEGER 走 auto / 3 次失败熔断 / 端到端 streamChat 长消息触发 compact 事件含 tier=auto。

**T2.2 修复的两个测试失败**（systematic-debugging 流程定位）：
- **Bug 1（熔断未触发）**：`compaction.ts:371-397` 原逻辑 `if (failures >= maxFailures)` 只在 maybeCompact 入口判断，导致「3 次 failures++ 之后 disabled 仍 false，要等第 4 次入口才设 true」。修复：`failures++` 之后立即判 `if (failures >= maxFailures) { disabled = true; opts.onError?.(...) }`——3 次失败后 `isDisabled()` 立即返回 true。移除入口处冗余的 `failures >= maxFailures` 分支（短路逻辑已由 disabled 接管）。`[16]` 段原熔断测试在新逻辑下仍通过（断言不变）。
- **Bug 2（端到端 compact 未触发）**：原测试输入 `'x'.repeat(50000)` ≈ 12500 tokens，小于 `KEEP_TAIL_TOKENS=20480`，`findCutPoint` 从尾部累计到 20480 才切，但总共才 12500 → cutPoint=0 → `maybeCompact` 直接返回 undefined，不触发 compact 事件。修复：测试输入加大到 `'x'.repeat(100000)`（≈25000 tokens > 20480），findCutPoint 找到切点 1，正常走 auto 分支。属测试设计问题（输入不够大），非代码 bug——按 plan.md 范围决策「核心逻辑不重写」改测试。

**T2.2f 文档同步**：README Layer 7 由「固定五段摘要」更新为「T2.2 三层：microCompact 50% / autoCompact 80%」；事件协议 `compact` 标注 `tier?: 'micro' | 'auto'` 字段；新增「T2.2 三层压缩」章节（阈值/熔断/重注入预算 plan 4K + files 8K + skills 2K）。

- 验证：`test.js` 442 通过 0 失败（[42] 段 16 断言 + [43] 段 14 断言全绿，含修复的 2 个失败断言）；`verify-tools.js` 252 通过 0 失败；三处 tsc --noEmit 通过；lint 0 error（11 存量 warning）。

### 遗留问题（阶段 0 收尾时仍开放）
- ~~`memory_mode` 的 `'basic'` 与 `'summary'` 尚未区分（chat.ts 只分 off/非 off）——summary 模式行为等同 basic，待 T2.1/T2.2 深化。~~ **已解决**：T2.1 已完成 basic/summary 区分（memdir 选择性召回仅 summary 模式触发，test.ts [36] 段断言），T2.2 不涉及 memory_mode。
- webSearch 仅 DuckDuckGo 硬编码实现；前端「联网」按钮仅切换 webview 面板显示，与 LLM web_search 工具无关（有意保留现状）。
- pre-commit 生效需 `git config core.hooksPath scripts/hooks`。
- lint 剩余 11 个存量 warning（未使用变量等，渐进清理）。
- icon.png 为程序生成的基础图形，后续打包分发时可按需替换 + 补 electron-builder build.win.icon 配置。


### T2.2 规划记录（2026-08-06，待执行）

**探查发现**：T2.2 核心代码（microCompact / buildInjection / 三层编排 / 闭包透传 / tier 字段）已在 compaction.ts / chat-config.ts / chat.ts 实现，非从零开发。本次范围为"修接线 + 补测试"。

**核心 bug**：chat.ts:589-591 与 agent.ts:289 外层门限 `tokens > window - 16K`（≈88-92%）高于 80% auto 阈值，致 50% microCompact 永不触发——三层逻辑写在 maybeCompact 内部却被外层短路。

**设计决策**（用户 2026-08-06 确认）：
- 范围：修接线 + 补测试，核心逻辑不重写
- 外层门限：移除 token 判断，保留 `maybeCompact && contextWindow` 存在性检查
- micro 事件：复用 compact 事件加 `tier?: 'micro' | 'auto'` 字段，micro 轮跳过 saveSummary
- 小修：agent.ts 字面量 16384 随门限行删除；buildInjection 加 workspace 参数

**待执行子步骤**：T2.2a–f（见上方子步骤表）。

**遗留问题收尾**：plan.md 原「遗留问题」中"memory_mode 的 basic 与 summary 尚未区分——待 T2.1/T2.2 深化"一项，T2.1 已完成 basic/summary 区分（[36] 段断言），本条标注为已解决；T2.2 不再涉及 memory_mode 区分。

---

### 交互体验 / 零延迟优化（2026-12-17）

- **实时流式修复**：`backend/chat.ts` 与 `backend/agent.ts` 移除 `collect()` 整轮缓冲，改为 `forward`/`drain` 逐 token 转发（首 token 不再等待整轮生成完成）；HTTP SSE 增加 `flushHeaders()` + `setNoDelay(true)` + `X-Accel-Buffering: no`。
- **启动体验**：`src/App.tsx` 启动向导仅在首次（`setupCompleted=false` 且无模型）自动弹出，已有模型配置的老用户直接进入主界面；`ChatPage` 在后端就绪 + 配置 bootstrap 完成后才挂载；健康检查轮询 1s → 250ms。
- **渲染与交互**：`ChatPage` 改逐字段 store 订阅 + token rAF 批处理 + 贴底滚动（用户上翻不抢滚动）；面板组件 `memo` 隔离；`InputArea` 修复无响应的权限按钮（显示实际权限模式并打开设置）与 `+` 按钮（打开工作区）、占位文案去掉未实现的 `/` 指令。
- **类型修复**：`src/electron.d.ts` 补 `webview.setVisible`/`onZoomChanged`/`open(): Promise<void>`，`BrowserPanel` 可选链修复（前端 `tsc --noEmit` 恢复 0 错）。
- **验证**：`test.ts` 新增 [50] 流式实时性 4 断言；`test.js` 536 通过 0 失败；`verify-tools.js` 286 通过 0 失败；三处 `tsc --noEmit` 全部 0 错；`npm run lint` 0 error（17 存量 warning）。

---

### 专家内化（Expert cultivation，2026-12-17）

> 用户目标：技能只是训练数据，专家要真正"养"出来、把技能内化成本能；不能让一个专家挂一堆 skills 把上下文撑爆，也不能离开 skill 就不会干活。

- **新增 `backend/experts/manager.ts`**：`compileExpertFromSkill`（LLM 蒸馏或确定性压缩成内化手册，默认 ≤8000 字符，references 索引，内容不变不涨版本）、`refineExpert`（最近对话/notes → 新版本，旧版进 history 保留 5 个）、`rollbackExpert`、`listExperts/getExpert/saveExpert/deleteExpert`；持久化 `~/.moe-agent/experts/<id>.json`（`MOE_EXPERTS_DIR` 可覆盖）。
- **运行时单一专家**：`config.expert_id` 命中后 `buildExpertSystemPrompt` 直接注入内化手册；忽略 `active_skills`/triggers（不再多技能摘要）；过滤全部 `skill_*` 工具；手册随 system 消息跨压缩保留；专家不存在时回退旧模式并告警。
- **API**：`GET /api/experts`、`POST /api/experts/compile|refine|rollback`、`DELETE /api/experts?id=`。
- **前端**：`AppConfig.expertId`（ChatPage 传 `expert_id`）；设置「技能」页改「专家」页（内化/重新内化、设为当前专家、用对话进化、查看手册、回滚历史）；首启向导第 4 步改单选专家（点击即确定性瞬时内化）。
- **验证**：`test.ts` 新增 [51] 14 断言（确定性内化/路由指令剥离/预算/索引/持久化/id 稳定/幂等/refine 版本/回滚/系统提示注入/不注入多技能/不暴露 skill_*）；`test.js` 550 通过 0 失败；`verify-tools.js` 286 通过 0 失败；三处 `tsc --noEmit` 0 错。
- **自动进化门禁（[52]）**：新增 `setExpertCases` / `evolveExpert` / LLM 自动出题（`generateEvalCases`，compile 时 3–5 条用例）、`/api/experts/evolve|cases` 路由、`chat.ts` 错误/纠正信号后台触发（需 `expert_auto_evolve` 且已有用例）。候选评测严格优于当前才采纳，否则拒绝并记 `evolutionLog`（防退化）。`test.js` 557 通过 0 失败（[52] 7 断言）；`verify-tools.js` 286 通过 0 失败。

---

### 分发体验：签名 / 自动更新 / 沙箱兼容（2026-12-18）

- **代码签名**：`scripts/dev-cert.ps1` 生成/复用当前用户自签名代码签名证书（`~/.moe-agent/certs/moe-dev-signing.{pfx,cer,pass}`，公钥加入 CurrentUser Root）；`scripts/electron-sign.cjs` 作为 electron-builder `win.signtoolOptions.sign` 自定义钩子，用 PowerShell `Set-AuthenticodeSignature` 签 app 内 exe 与 NSIS 安装包（本机 signtool 导入 PFX 失败，故用 PowerShell）。支持正式分发：设置 `CSC_LINK`/`CSC_KEY_PASSWORD` 时钩子回退 signtool；`MOE_SKIP_DEV_SIGN=1` 跳过签名；构建末尾打印各产物 Authenticode 状态（本次构建 `MOE Agent.exe` / `MOE-Agent-Core.exe` / 安装包全部 `Valid`）。
- **自动更新**：新增运行时依赖 `electron-updater`（6.8.11）；`electron/main.ts` 集成自动检查（打包态启动 8s 后 + 每 6h）、下载进度、`update-downloaded` 事件与 IPC（`updater:check|status|install`）；`electron/preload.ts` + `src/electron.d.ts` 暴露 `electronAPI.updater`；`src/components/UpdateBanner.tsx` 显示下载进度/「重启并安装」/手动检查结果；帮助菜单增加「检查更新」。`electron-builder.yml` 显式配置 `publish: github literature95/MOE`；`latest.yml` 校验与签名后安装包 sha512/size 一致。
- **沙箱兼容**：包装器 `MoeLauncher.cs` 改为先以正常 Chromium 沙箱启动，4 秒内若核心以非 0 退出（本机为 `0x80000003/0xC0000005`）则写 `data/launcher.log` 并自动用 `--no-sandbox` 重试一次；`MOE_FORCE_NO_SANDBOX=1` 可强制跳过首次尝试。`Start-MOE-Agent.cmd` 不再硬编码 `--no-sandbox`，只做环境隔离后调用包装器。
- **验证**：三处 `tsc --noEmit` 0 错、lint 0 error；`npm test` 660+286 断言通过；打包成功；最终免安装版从 DSH 环境直接启动时记录 sandbox 失败并自动 `--no-sandbox` 回退成功（5 进程存活/窗口标题 MOE Agent），`electronAPI.updater` 可用。

### 启动器改名（2026-12-18）

- 按用户要求把免安装版入口从 `MOE Agent.exe` 改为 **`MOE.exe`**：`electron-builder.yml` extraFiles 输出名、`Start-MOE-Agent.cmd`、`scripts/dist-win.mjs` 签名校验路径、README 同步；核心仍为 `MOE-Agent-Core.exe`。
- 重新打包并验证：`win-unpacked` 仅存在 `MOE.exe`（包装器）与 `MOE-Agent-Core.exe`，无旧 `MOE Agent.exe`；`MOE.exe` 签名 `Valid`，直接双击可启动（DSH 环境沙箱失败后自动 `--no-sandbox` 回退，窗口标题 MOE Agent）；`latest.yml` 与安装包 sha512/大小一致。

### 本地模型路由 / 故障转移 / 聚合（参考 CC Switch，2026-12-18）

- **后端 `backend/routing/gateway.ts`**：本地 HTTP 网关（仅 127.0.0.1，默认 8721，配置 `~/.moe-agent/routing.json`，`MOE_ROUTING_PATH` 可覆盖；模型目标读 `config.json` 的 `models` 条目，`MOE_CONFIG_PATH` 可覆盖）。暴露 `GET /v1/models`、`POST /v1/chat/completions`、`GET /health`；内部复用 `getLLM`，因此上游 OpenAI/Anthropic 均可接入。
- **聚合**：`aggregate=true` 时 `/v1/models` 列出所有已配置模型 `<provider>/<model>`（重名加 `@entryId`/`#2`）+ 显式路由名；按聚合模型请求直接路由到对应条目，不做故障转移。显式路由优先。
- **故障转移与熔断**：路由 `{ id, failover, retries, timeoutMs, targets:[{entryId,model}] }`；priority 队列，失败自动切换（仅在尚未向客户端提交响应前，流式首 token 前可切换）；`retries` 额外全队列重跑轮数；每 target 独立熔断器（failureThreshold/resetTimeoutMs/successThreshold，closed→open→half_open→closed）；`getRoutingSnapshot` 返回 config/status/models/health/events。
- **后端 API**：`GET /api/routing`、`PUT /api/routing`（保存并热应用，支持启动/重启/停止）、`POST /api/routing/reset`；daemon 启动时 `startRoutingGateway()` 按配置启动。
- **前端**：`src/api.ts` 加 Routing 类型与 fetch/save/reset 函数；新增 `src/components/settings/RoutingTab.tsx`（开关、端口、聚合开关、熔断参数、路由/目标增删改排序、健康徽章、模型目录、事件日志）；SettingsPanel 新增「路由」Tab。
- **验证**：`test.ts` 新增 [53] 15 断言（配置归一/网关监听/聚合目录/主目标 500→备目标成功/熔断后跳过主/事件留痕/聚合模型直连/流式 SSE/未知模型 404/管理 API/关闭监听），`test.js` 675 通过 0 失败，`verify-tools.js` 286 通过 0 失败；三处 `tsc --noEmit` 0 错、lint 0 error。

### Anthropic `/v1/messages` 入口（2026-12-18）

- 决定：继续使用 Electron，不迁 Tauri；参考 CC Switch 的网关/故障转移/客户端接入交互继续补齐模型接入层。
- `backend/routing/gateway.ts` 新增 `POST /v1/messages`（Anthropic Messages 兼容，流式 + 非流式），与 OpenAI `/v1/chat/completions` 共用同一套路由队列、故障转移、熔断与事件；新增 `toAnthropicLLMMessages`（system/text/image/tool_use/tool_result → 内部 LLMMessage）、`toAnthropicToolDefs`（input_schema → parameters）、`formatAnthropicMessage`，并复用 `attemptStream` 按协议输出 Anthropic SSE（message_start/content_block_start/content_block_delta/message_delta/message_stop）或 OpenAI SSE。
- `GET /v1/models` 按请求头（`anthropic-version` / `x-api-key`）返回 Anthropic 风格模型列表（type/display_name/created_at）或 OpenAI 风格列表；错误响应也按协议返回对应格式。
- RoutingTab 端点说明改为同时展示 OpenAI Base URL（`http://127.0.0.1:<port>/v1`）与 Anthropic Base URL（`http://127.0.0.1:<port>`）。
- 验证：`test.ts [53]` 新增 3 断言（Anthropic 非流式响应、Anthropic 流式 SSE、Anthropic 风格 /v1/models），`test.js` 678 通过 0 失败、`verify-tools.js` 286 通过 0 失败（共 964）；三处 tsc 0 错、lint 0 error。

### 客户端接管 / 请求统计（参考 CC Switch 应用路由，2026-12-18）

- **Claude Code 配置接管**：RoutingConfig 新增 `clients.claudeCode`（默认 false）。`applyClaudeCodeTakeover(baseUrl)` 只改 `~/.claude/settings.json` 的 `env.ANTHROPIC_BASE_URL=http://127.0.0.1:<port>` 与 `env.ANTHROPIC_AUTH_TOKEN=PROXY_MANAGED`，首次接管前的原始值（含缺省状态）存入 `~/.moe-agent/routing-takeover.json`；`restoreClaudeCodeTakeover()` 按备份恢复。网关启用且接管开启时 applyNow 自动接管；关闭接管/停用路由时恢复；Electron `before-quit` 调 `POST /api/routing/takeover/restore {disable:false}` 临时恢复（下次启动重接管），daemon `exit` 钩子兜底；`MOE_CLAUDE_SETTINGS_PATH`/`MOE_TAKEOVER_PATH` 可覆盖路径。新增端点 `POST /api/routing/takeover/restore`（`disable:true` 还会写回 `clients.claudeCode=false`）。RoutingTab 增加接管开关、恢复按钮、Claude Code/OpenAI 环境变量复制按钮。
- **请求统计与日志**：`RoutingSnapshot` 新增 `stats`（totalRequests/succeeded/failed/prompt/completion/totalTokens/byModel）、`requests`（最近 30 条返回；内存保留 100 条：模型、协议、stream、状态、target、attempts、latencyMs、tokens、error）与 `takeover`（claudeCode.active/settingsPath）。`runCompletion` 在成功/失败/无 target/不可重试/流式已提交失败等路径记录；attemptStream 返回值补 usage。RoutingTab 展示本次运行统计与最近请求日志。
- **验证**：`test.ts [53]` 新增 3 断言（stats/requests 记录、接管写入并保留其他配置、关闭接管恢复原始值），`test.js` 681 通过 0 失败、`verify-tools.js` 286 通过 0 失败（共 967）；三处 tsc 0 错、lint 0 error；重新打包签名 Valid。

### 方向修正：先做好 MOE 自己（2026-12-18）

- 用户决定：**不和其他智能体/CLI 相连，先做好自己**。撤销上一节的 Claude Code 配置接管/退出恢复/恢复端点等外部接管代码（`clients`、takeover 状态、`before-quit` 钩子、`/api/routing/takeover/restore`、相关 UI 与环境变量覆盖均移除）；保留对 MOE 自身有用的网关请求统计/日志。
- **MOE 自用路由模型**：RoutingTab 新增「设为 MOE 当前模型」按钮：保存当前路由草稿并强制 `enabled=true`，读取保存后的 `snapshot.models`（路由名 + 聚合模型），在 `config.models` 中新增/更新一条 `id='moe-router-local'`、`provider='openai'`、`apiKey='moe-local'`、`baseUrl=snapshot.status.baseUrl`、`label='MOE 本地路由'` 的模型条目，并 `setConfig({ models, activeModelId: entry.id })`；之后 MOE 自己的对话/工具循环经本地网关执行，自动获得优先级故障转移、熔断与聚合模型列表。`RoutingTab` 通过 SettingsPanel 接收 `setConfig`。
- **防自环**：gateway `configuredEntries()` 与 RoutingTab 的 target 选择器均跳过 `id='moe-router-local'` 或 `apiKey='moe-local'` 的条目，不把它当作上游 target，也不进入 `/v1/models` 聚合目录；测试新增断言验证。
- **验证**：`test.js` 680 通过 0 失败、`verify-tools.js` 286 通过 0 失败（共 966）；三处 tsc 0 错、lint 0 error；重新打包签名 Valid；打包版实测「设为 MOE 当前模型」写入 config 并切为当前模型、网关统计/日志正常。

### 模型自管上下文 + 用量计量表（参考 FreeHand，2026-12-18）

- 用户确认从 FreeHand 的启发中先做两件事：**模型可见用量计量表** + **可选模型自管上下文**（不接其他智能体）。
- 新增 `backend/tools/context-tools.ts`：`formatContextMeter` 生成 `[context-meter] round=... context_tokens≈... context_window=... session_requests=... input_tokens=... output_tokens=... cost_usd=... elapsed_s=... [/context-meter]`；`createContextTools` 提供 `context_view`（可编辑前缀编号 1..N 的 role/chars/estimated_tokens/preview；排除 system 与当前 assistant 工具调用消息）与 `context_edit`（remove/replace 区间，replace 支持 user/assistant 摘要）；`validateTranscript` 校验 assistant `tool_calls` 与 `tool` 结果配对（缺失/孤立/未知 id 均拒绝；system 不可编辑）。两个工具 `isReadOnly=true`，不会执行文件操作。
- `backend/chat.ts`：`ChatConfig.context_mode`（默认 auto；model 才启用自管）。model 模式跳过循环顶部阈值压缩（413 反应式兜底保留），把两个 context 工具加入 batchTools（不传给子代理 agentTool）；系统提示追加自管说明。两种模式在每轮工具结果（含 Nota 全拒绝路径）末尾用 `appendContextMeter` 追加 meter；`activeMessages` 在 messages 构造后赋值供工具闭包使用；`llmRounds` 记录模型调用轮次、`lastCallUsage` 记录最近 usage、耗时用 `streamStartedAt`。`attemptStream` 返回值补 usage（上一轮已做）。
- 前端：`AppConfig.contextMode?: 'auto' | 'model'`（默认 auto），`useChatStream` 发送 `context_mode`；`ContextTab` 增加「自动压缩（默认）/模型自管（实验）」切换与说明。
- 测试：`test.js [54]` 10 断言（context_view 编号、非法配对拒绝、remove、replace、计量表格式化×2、streamChat 工具结果含 [context-meter]、auto 模式不暴露 context 工具、model 模式暴露两工具、context_edit 删除旧历史并立即影响下一次模型请求）；`test.js` 690 + `verify-tools.js` 286 = 976 通过；三处 tsc 0 错、lint 0 error；重新打包签名 Valid。

### 主对话网络重试 / 中断恢复（参考 FreeHand，2026-12-18）

- `backend/models/llm.ts`：错误对象新增 `retryAfterMs`（解析 `Retry-After` 秒或 HTTP 日期）；`backend/agent.ts` 的 `isRetryableError` 增补流中断相关错误（terminated/socket hang up/other side closed/connection reset/UND_ERR_/ECONNABORTED/EAI_AGAIN/overloaded）。
- `backend/chat.ts`：重写 `streamAssistant` 的尝试循环。`ChatConfig.max_retries` 默认 3（0-10）；可重试错误在未耗尽次数时 yield 新 ChatEvent `retry`（attempt/delay_ms/reason/keep_chars/discarded_chars），等待 `max(retryBackoffMs(attempt), min(retryAfterMs, 120000))`（`sleepAbortable` 可被用户取消），然后从同一 `msgs` 重新请求；失败尝试的 partial 内容不进 `messages`，`assistantReply` 截回本轮 `replyStart`；413 压缩路径保留并会通知前端回滚部分内容（attempt=0）。
- `backend/types.ts` / `src/api.ts`：ChatEvent / ChatStreamEvent 新增 `retry`。`src/hooks/useChatStream.ts` 收到 retry 时取消 token 缓冲、`fullContent` 截回 `keep_chars`、`updateLastMessage(fullContent)`（保留此前工具结果），失败半截消失后重试输出正常追加。
- 测试 [55] 5 断言（503 + Retry-After:1 → retry 事件 attempt=1 等待≥1s；重试成功；partial 中断 → discarded_chars 回滚并得到 CLEAN-FINAL；会话不含 partial-garbage；401 不重试）。`test.js` 695 + `verify-tools.js` 286 = 981 通过；三处 tsc 0 错、lint 0 error。

### 根目录整理与文档更新（2026-12-18）

- 将根目录的 `plan.md` 移入 `docs/plan.md`（`git mv`，保留历史）；README 内引用与 §9 文件树同步更新，并新增「根目录约定」说明。
- 根目录 4 个日志归档到 `logs/`：`dist-win.log`、`npm-ci.log`、`npm-install.log`、`debug.log`；清理空 `.tmp-run/` 与测试残留 `.moe-agent/tool-results/p1.txt`（整个 `.moe-agent/` 为 gitignore 的运行时目录，删除后 0 文件）。
- `.gitignore` 增加 `logs/`、`.tmp-run/`、`.tmp-build/`，避免本地日志和构建临时目录反复污染根目录；根目录仅保留源码/配置/标准入口 + `docs/` + `scripts/` + `resources/` + `skills/` + 运行时生成目录（`dist/`、`dist-package/`、`node_modules/`、`logs/`）。
- README 已同步当前功能与测试数字（695 + 286 = 981）；文档移动与目录整理不改变功能，保持不变更的测试基线。

### 应用工程迁入 desktop/（对齐 FreeHand 子目录布局，2026-12-19）

- 用户要求向 FreeHand 学习，把应用相关目录/配置收进子目录：原根目录的 `backend/`、`electron/`、`src/`、`resources/`、`scripts/`、`skills/`、`.moe/`、`.npmrc`、`.prettierignore`、`.prettierrc.json`、`electron-builder.yml`、`eslint.config.mjs`、`index.html`、`package.json`、`package-lock.json`、`postcss.config.js`、`start-backend.js`、`tailwind.config.js`、`tsconfig.json`、`vite.config.ts` 以及本地目录 `node_modules/`、`dist/`、`dist-package/`、`logs/` 全部迁到 `desktop/`。
- 迁后仓库根只保留：`.git/`（隐藏）、`.gitignore`、`.gitattributes`、`README.md`、`docs/`、`desktop/`。`desktop/` 内部保持原有相对结构（`backend/tsconfig` 的 `outDir: ../dist/backend`、`electron/main.ts` 的 dev 资源根 `__dirname/../..`、`scripts/*` 的 `root = scripts/..` 均仍成立，无需改源码相对路径）。
- 路径相关脚本更新：`desktop/scripts/hooks/pre-commit` 先 `cd "$(git rev-parse --show-toplevel)/desktop"`，lockfile 检查匹配 `^desktop/package-lock\.json$`；启用命令改为 `git config core.hooksPath desktop/scripts/hooks`。`desktop/scripts/check-readme-numbers.mjs` 的 README 路径改到仓库根（脚本上两级），`desktop/scripts/*`、`desktop/backend/paths.ts` 仍以 `desktop/` 为项目根，无需改。
- `.gitignore` 重写为以 `desktop/` 为前缀（`desktop/node_modules/`、`desktop/dist/`、`desktop/dist-package/`、`desktop/logs/`、`desktop/.tmp-*`、`desktop/resources/MOE-Agent-Launcher.exe` 等）；`.gitattributes` 的钩子 LF 规则更新为 `desktop/scripts/hooks/pre-commit`。
- README 更新：顶部新增迁移说明与「npm 命令先 cd desktop」；Quick Start/打包/最小执行路径代码块加 `cd desktop`；21 个源码 Markdown 链接加 `desktop/` 前缀；§6.5 钩子路径与启用命令更新；§9 标题/根目录约定/文件树改为 `desktop/` 内结构（移除已不在 desktop 的 `docs/`、`.gitignore`、`.gitattributes` 行）。`docs/plan.md` 顶部加历史路径说明。
- 验证：在 `desktop/` 下运行 `npm run build:backend`、`node dist/backend/test.js`、`node dist/backend/verify-tools.js`、`npm run lint`、`npm run build`；pre-commit 钩子从仓库根触发时能正确 `cd desktop` 并检查 `desktop/package-lock.json`；`npm run dist:win` 重新生成 `desktop/dist-package/`（之后清理本地生成物）。
