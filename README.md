# MoE

> 一句话定义：MoE 是一款**零框架、本地优先**的桌面 AI 助手，把「聊天、工作区理解、文件操作、技能扩展」整合成一个可直接运行的 Electron 应用，后端为独立 daemon 子进程，按部署形态在 **named pipe + CBOR**（Electron）与 **HTTP + JSON**（浏览器/standalone）双通道间自动切换。

> **目录结构（2026-12-19 起，对齐 FreeHand 的子目录布局）**：仓库根目录只保留 `desktop/`、`docs/`、`README.md` 与隐藏的 `.git` / `.gitignore` / `.gitattributes`；应用源码、`package.json`、依赖和构建产物全部在 `desktop/` 下。**所有 npm 命令请先 `cd desktop`**；下文行内源码路径（`backend/...`、`electron/...`、`src/...`、`scripts/...` 等）默认相对 `desktop/`，Markdown 链接已带 `desktop/` 前缀。

---

## 1. 项目名称与一句话定义

- **项目名称**：MoE（npm 包名 `moe`）
- **一句话定义**：见上方引用块。
- **当前阶段**：可运行的基础能力集——模型可在上下文中读取、理解并操作本地工作区文件，通过技能机制增强任务执行；已具备记忆、用量统计、摘要压缩、网页视图嵌入；支持**对话模式 / 工作模式**双模式，工作模式可由输入文档自动驱动 AI 改写项目输出文档并保留历史版本。

---

## 2. 核心上下文（技术栈、依赖关系、模型兼容性）

### 2.1 技术栈

| 层       | 技术                                                                                          | 说明                                                                                                                                          |
| -------- | --------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| 前端     | React 18 + TypeScript + Vite 5 + Tailwind CSS 3 + Zustand 4                                   | `tsconfig.json`（`lib: ES2022`），Vite 负责构建                                                                                               |
| 后端     | Node.js 原生 `http` + `net` + `fetch`/undici                                                  | **零框架**（无 Express/Fastify/LangChain），全部 TypeScript，`tsc -b` 编译到 `dist/`                                                          |
| 桌面     | Electron 33                                                                                   | 主进程 spawn 后端 daemon 子进程 + named pipe IPC；一体化自定义顶栏（logo+标题+菜单同一行，`titleBarStyle:hidden` + overlay 保留系统窗口按钮） |
| 序列化   | CBOR（vendor pi 项目严格 RFC 8949 子集，MIT，零依赖）                                         | 仅用于 IPC 二进制协议；HTTP 走 JSON                                                                                                           |
| 依赖管理 | npm（**精确锁定**：`.npmrc` `save-exact=true`，直接依赖无 `^`/`~`，`package-lock.json` 为准） |                                                                                                                                               |

### 2.2 依赖关系（架构）

后端拆为独立 daemon 子进程，**按部署形态选择通道，运行中不做通道降级**：

```text
                      ┌─────────────────────────────┐
   React / TS 前端 ──▶│  src/api.ts（isIPCMode 检测）│
                      └──────────┬──────────────────┘
            ┌────────────────────┴────────────────────┐
            ▼ IPC（Electron 模式）              ▼ HTTP（浏览器/standalone）
   ┌───────────────────────┐         ┌──────────────────────────┐
   │ Electron 主进程        │         │ fetch http://127.0.0.1:8720│
   │  electron/main.ts      │         └──────────┬───────────────┘
   │   ├─ spawn daemon 子进程│                    │
   │   ├─ watchdog 重启      │                    │
   │   └─ ipc-bridge.ts      │                    │
   │      (named pipe + CBOR)│                    │
   └──────────┬─────────────┘                    │
              │ pipe                              │
              ▼                                   ▼
        ┌──────────────────────────────────────────────┐
        │ backend/daemon.js（TS 编译，统一入口）         │
        │   ├─ transports/pipe.ts  (named pipe + CBOR) │
        │   ├─ transports/http.ts  (http.Server + JSON)│
        │   ├─ router.ts          (21 路由 dispatch)    │
        │   ├─ chat.ts            (streamChat 流式)     │
        │   └─ models/llm.ts      (undici fetch + 全局  │
        │                          Dispatcher 代理/超时) │
        └──────────────────────────────────────────────┘
```

- **Electron 模式**：主进程 spawn daemon（`--pipe`），preload 通过 `electronAPI.api` 暴露 named pipe 客户端，DevTools Network 无 `127.0.0.1:8720` 请求
- **Standalone / 浏览器模式**：`daemon --port 8720` 跑 HTTP，前端 `fetch` 走 loopback
- **协议 v2**：`[4-byte BE length][CBOR payload]`，消息类型 `ready / call / response / stream:start / event / stream:end / stream:cancel / stream:steer`

### 2.2.1 Turn-based 循环（分层实现，见 TURN-BASED-LOOP.md）

后端核心为分层 turn-based 循环，依赖严格向下、各层独立可测：

```text
Layer 0  types.ts            事件/类型契约（AgentEvent / ChatEvent / ToolDef + 6 元数据字段 + 4 分类标记）
Layer 1  models/llm.ts       astream 流式 + stopReason + AbortSignal（fetch/读循环双重中止）
Layer 2  tools/pipeline.ts   prepare → execute → finalize 三阶段管道（校验/并行/截断/大输出落盘/失败当数据）
Layer 3  chat.ts             turn-based 双层循环 + length 三级恢复 + 循环顶部压缩 + P2-1 steer 流式插话（采样中打断 + 插话注入继续）
Layer 4  agent.ts            runTurn 纯函数 + TurnAgent（steering/followUp 队列 + retry 退避 + continue）
Layer 5  permissions.ts      权限决策链（危险命令硬规则 / 元数据推导 / getPath 精确越界 / isReadOnly 自动放行 / 弹窗 / auto classifier）
Layer 6  tools/plan-mode.ts  plan mode（enter/exit 两工具：只读探索 + 计划落盘资产 + allowedPrompts 类级预授权 + resume 联动）
Layer 7  store/compaction.ts 上下文压缩（T2.2 三层：microCompact 50% / autoCompact 80% + 熔断 + 反应式 413 重试 + 压缩后 plan/files/skills 重注入）
Layer 8  tools/agent-tool.ts 子 agent（递归 runTurn + explore/verification/general-purpose 内置 + 加载专家 expert:<id> + 后台化 + 状态/取消）
Layer 9  store/session.ts    JSONL append-only 会话存储 + turn 级 save point + 崩溃恢复（resume）+ permissionMode 联动 + P2-2 树形 fork（parentId）+ P2-4 压缩帧（zlib gzip）
```

- 循环引擎：`streamChat`（HTTP/IPC 共用）与 `runTurn`（子 agent / continue / SDK 复用）双入口
- 事件协议：`turn_start/end`、`permission_request`（弹窗）、`tool_start/update/end`、`compact`（T2.2 含 `tier?: 'micro' | 'auto'` 字段）、`agent_start/end`
- 工具注册表：[tools/registry.ts](desktop/backend/tools/registry.ts) `registerTool()` 动态注册（内置/MCP 共用）+ `getAllTools()` 按 `isEnabled`/`needsWorkspace` 门控装配；元数据（`isReadOnly`/`planSafe`/`category`/`getPath`）驱动权限放行与 plan 模式只读集，`getReadonlyTools()`/`getPlanSafeTools()` 派生
- 权限：`permission_mode = default / auto / bypass / plan`，危险命令任何模式不可绕过；`POST /api/permission` 响应弹窗
- 持久化：turn 级 save point 独立于 memoryMode 始终写入；T2.5 起 JSONL append-only 事件流（`meta`/`active`/`turn`/`summary`/`usage`/`permission`），工具痕迹（`tool_calls`/`tool_result`）随 turn 事件落盘不再被收尾 `saveMessages` 原子重写覆盖（T1.4 已知限制根源修复），`system` 每次重建不进 turn 事件；`GET /api/sessions/resume` 暴露崩溃现场，`resume=true` 续跑不走 LLM 重放，并联动恢复 usage + permissionMode（保持原会话权限模式，不依赖前端状态）
- T2.6 plan 资产化：plan 写盘到 `~/.moe/plans/<sessionId>-<n>.md`，`PlanModeState.planFile/planContent` 同步回写；`resume=true` 时 `getSessionPlanState` 调 `loadPlanFile` 恢复路径与内容（`active` 不恢复，避免误入只读模式）；`exit_plan_mode` 可选 `allowedPrompts: string[]`（格式 `"Tool:pattern"`，如 `"Bash:npm install*"` / `"write_file:src/*"`），通过后批量写 allow 规则 `source:'plan'`，会话结束（DELETE `/api/sessions`）或下次 `exit_plan_mode` 自动清空（不跨会话残留）；压缩器 `maybeCompact` 输出末尾追加 `## Active plan (re-injected after compaction)` 段，长实现任务上下文不飘移
- T2.2 三层压缩（microCompact + autoCompact）：循环顶部挂载点（chat.ts §② / agent.ts §②）已存在，决策集中 `maybeCompact` 内部，移除原外层 `tokens > window - 16K` 门限短路
  - **阈值**：`tokens > contextWindow * 0.5` → `tier='micro'`（无 LLM，扫 `role='tool'` 按 `tool_call_id` 分组保留最近 4 组，更早的 `tool_result` 体替换为 `[Truncated: tool <name> result, <chars> chars]` 占位，不删 user/assistant 文本）；`tokens > contextWindow * 0.8` → `tier='auto'`（LLM 五段摘要 + autoCompact 前先调 microCompact 预减负，避免 LLM 读无效 tool_result）；413 反应式路径以 `MAX_SAFE_INTEGER` 调用，必走 auto 分支
  - **熔断**：`summarize` 返回 null 时 `failures++`，达 `MAX_COMPACTION_FAILURES=3` **立即** 置 `disabled=true`（不再等下次入口处才生效），后续 `maybeCompact` 入口短路返回 undefined
  - **重注入**（`buildInjection`）：autoCompact 后在 boundary 末尾追加 `## Active plan`（4K 预算，来源 `getActivePlan()` 闭包，T2.6 透传）+ `## Recent files`（8K 预算，最近被 `@file:` 引用的文件前 200 行，`workspace` 解析基准目录，T2.2c 修复）+ `## Active skills`（2K 预算，name+description）；无任何重注入内容返回空串；拼接顺序 `attachments < plan < files < skills`
- **模型可见用量计量表**（参考 FreeHand）：每轮工具结果末尾追加 `[context-meter] round=... context_tokens≈... context_window=... (占比) session_requests=... input_tokens=... output_tokens=... cost_usd=... elapsed_s=... [/context-meter]`（`backend/tools/context-tools.ts` 的 `formatContextMeter`）。auto/model 两种上下文模式都会追加；下一轮模型就能看到上下文占用、会话已用 token/费用/耗时，据此决定是否压缩或换策略。
- **模型自管上下文（实验，默认关闭）**：`AppConfig.contextMode: 'auto' | 'model'`（后端传 `context_mode`），设置 →「上下文」可切换。`model` 模式跳过阈值 micro/auto 压缩（仅 413 超限兜底压缩一次），并向模型额外暴露 `context_view`（编号、字符、估算 token、内容摘要；编号从 1 起、不含 system；当前轮 assistant 工具调用与待返回结果暂不可编辑）和 `context_edit`（`remove` / `replace` 区间；replace 生成一条 user 或 assistant 摘要消息）。每次编辑先 `validateTranscript` 校验 assistant `tool_calls` 与 `tool` 结果的配对，越界、空摘要、孤立 tool 结果、缺失工具结果等一律拒绝且不修改；system 不可编辑。`auto` 模式保持现有压缩，不暴露这两个工具。
- **主对话网络重试 / 中断恢复**（参考 FreeHand）：`streamChat` 的流式采样对可重试错误（429/5xx/网络失败/连接中断/stream terminated 等 `isRetryableError` 判定）自动重试，默认最多 3 次（`ChatConfig.max_retries` 可调 0-10，0 关闭）；退避复用 `retryBackoffMs`（指数 + 抖动），并尊重响应头 `Retry-After`（秒或 HTTP 日期，最长等待 120s）。新增 `retry` ChatEvent：`{ attempt, delay_ms, reason, keep_chars, discarded_chars }`；一旦失败尝试已流出部分文字，后端把 `assistantReply` 截回本轮起点、前端取消 token 缓冲并把最后一条消息截回 `keep_chars`，下一轮从干净上下文重新请求；已经完成的工具结果会保留，失败半截不写入会话。`401/403` 等不可重试错误立即报错；413 反应式压缩路径仍保留。

### 2.3 模型兼容性

内置 **144 个提供商**（数据源 [backend/models/providers.seed.json](desktop/backend/models/providers.seed.json)，其中 82 家从 CC Switch 预设库按根域名去重迁移、合并同厂商套餐/地区后补充），按 `api_format` 分两种调用协议：

> **提供商目录生成化**（对齐 Pi 的 `generate-models.ts` 模式）：运行时数据唯一来源是 [providers.generated.ts](desktop/backend/models/providers.generated.ts)（**禁止手改**），由 [scripts/generate-providers.mjs](desktop/scripts/generate-providers.mjs) 生成。改提供商编辑 seed JSON 后运行 `npm run generate:providers`；联网刷新易漂移字段（default_model / context_window / capabilities，从 models.dev 实时目录合并，支持 `HTTP_PROXY`/`HTTPS_PROXY` 透传）用 `npm run refresh:providers`；pre-commit 内置 `npm run check:providers` 校验 seed 与生成产物一致性，杜绝手写漂移。

| `api_format`  | 协议                                                           | 代表提供商                                                                |
| ------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `openai_chat` | OpenAI Chat Completions（`/chat/completions`，SSE `data:` 行） | OpenAI、DeepSeek、Kimi、通义千问、智谱、豆包、OpenRouter、Ollama 等 62 个 |
| `anthropic`   | Anthropic Messages（`/v1/messages`，`content_block_*` 事件）   | Anthropic 官方及 CC Switch 迁移的 Anthropic 兼容中转/云厂商等 82 个       |

按 `category` 分类：

- `official`：OpenAI / Anthropic / Google Gemini
- `cn_official`：DeepSeek / Kimi / 通义千问 / 智谱 GLM / 百炼 / StepFun / MiniMax / 豆包 / 百度千帆 / BytePlus / 小米 MiMo / Longcat / KAT-Coder
- `aggregator`：OpenRouter / SiliconFlow / AiHubMix / Nvidia NIM / Together AI 等 20+
- `third_party` / `cloud_provider`：xAI / Azure / AWS Bedrock 等
- `local`：Ollama（`http://localhost:11434/v1`）

**能力标记** `capabilities`：`vision`（图像输入）、`tool_calling`（函数调用）、`streaming`。Anthropic 格式由 [backend/models/llm.ts](desktop/backend/models/llm.ts) 的 `_streamAnthropic` 自动完成 OpenAI ↔ Anthropic 消息/tool 结果格式互转。

**视觉能力判定**：工作模式按 `supportsVision = config.vision === true || 提供商 capabilities 包含 vision` 判断；`deepseek` 提供商已标记 `vision`（其 `deepseek-flash` / DeepSeek-V4.1-Flash 官方原生支持图像输入，兼容 OpenAI 的 `image_url` base64 data URL 多模态消息）。支持视觉时输入文档中的本地截图（`@file:` 图片引用）会作为多模态内容附带（最多 6 张、单张 ≤5MB），否则只推送 warning 提示且不附带图片。

**模型列表获取与选择**：`POST /api/models/list { provider, base_url, api_key }` 会按协议请求提供商的 `GET /models`（OpenAI 兼容 `/models`，404/405 时回退 `/v1/models`；Anthropic 为 `/v1/models`，带 `x-api-key`/`anthropic-version`），统一返回 `{ ok, models: [{ id, name }], error }`；`name` 优先取接口 `display_name/displayName/name`，否则由 id 美化（如 `deepseek-v4.1-flash` → `DeepSeek V4.1 Flash`）。设置面板「测试并添加」与首启向导「添加并继续」不再要求手动选模型：点击后自动拉取该提供商全部模型，选一个默认模型做连通性测试后把**全部模型**一次性写入同一配置（`ModelEntry.models` 保存完整模型 id 列表，`model` 为当前选中项），并在「已添加的模型」显示模型数量。同一提供商 + Base URL + API Key 只保留一条模型配置（`upsertModelGroup`）；聊天输入栏的模型选择器打开时按已配置提供商的 Base URL / API Key 实时拉取列表（失败时回退配置里的全部已保存模型），按提供商分组（左对齐小写组名）展示美化后的模型名，当前模型右侧显示 ✓，切换模型名只更新该条配置的 `model` 字段并设为当前模型。

### 2.4 专家内化（Expert cultivation）

> 一句话：**技能是训练数据，专家是最终形态**。专家是拥有内化知识与能力的角色，回答「谁来做」，与「任务」（目标 + 验收，回答「做什么」）分离：主 tab「专家」是专家列表，主 tab「任务」才是任务列表。一个会话只启用一个对话专家；把技能蒸馏成一份紧凑的「内化手册」直接注入系统提示，不再每次对话都去调用 `skill_*` 工具，也不再叠加多个 skills 把上下文撑爆。任务则可绑定多位专家协作（`expertIds`），或按需要现场构建新专家（`forge` / `expert_forge`）。

- **数据来源**：`skills/<dir>/SKILL.md`（frontmatter + 正文/`## inject`）+ 目录内 `references/*.md` 等训练材料（总计 ≤ 80K 字符参与蒸馏，文件清单落 `referenceIndex`）。
- **compile（内化）**：`POST /api/experts/compile { skill_name, llm?, use_llm?, max_chars? }`。有完整 LLM 配置时用 LLM 蒸馏成内化手册（第二人称、可执行规则/流程/检查清单/输出规范/禁忌，禁提“技能/加载 skill_*”）；LLM 不可用或失败自动退回确定性压缩（按标题/关键词优先级截取）。产出统一经 `stripSkillRouting()` 剥离“必须先加载/调用某 skill”这类路由指令，确保专家不依赖外部技能。手册硬上限默认 8000 字符（可调 1000–20000），相同内容重复内化不涨版本，内容变化则 `version+1`。
- **refine（一步一步养专家）**：`POST /api/experts/refine { expert_id, llm, session_id?, notes? }`。用最近对话（最近 16 条，单条 ≤1500 字）或用户补充经验/纠偏迭代新版手册；旧版进入 `history`（保留最近 5 个版本）。
- **rollback（回滚）**：`POST /api/experts/rollback { expert_id, version }`。恢复历史版本内容并生成一个新版本号，便于继续向前演进。
- **eval gate（评测门禁）**：`POST /api/experts/evolve { expert_id, llm, session_id?, notes? }`。先生成候选手册，再用专家自带的评测用例（`cases`：`input` + `mustInclude`/`mustNotInclude` 子串断言）分别跑当前版与候选版；**候选通过数严格大于当前版才采纳**（升版 + 旧版进 history），否则拒绝并写 `evolutionLog`（保留最近 10 条）。LLM 内化（compile）时会自动生成 3–5 条评测用例；也可用 `POST /api/experts/cases` 手动设置。无评测用例时 evolve 直接采纳（等价 refine，仅手动触发）。
- **自动进化**：会话配置 `expert_auto_evolve`（前端 `config.expertAutoEvolve`，默认关）。开启后，若本轮出现错误或用户纠正信号（正则 `EXPERT_CORRECTION_RE`）且专家已有评测用例，后台异步调用 `evolveExpert`（不阻塞当前流、不额外 yield 事件），结果写入专家 `evolutionLog` 与后端日志；没有评测用例则跳过自动进化，避免无门禁改提示词。
- **持久化与底层内核（三件套 + skills 补充）**：每位专家一个目录 `~/.moe/experts/<id>/`（id = 名称 slug + 6 位 hash，稳定可复现；可用 `MOE_EXPERTS_DIR` 覆盖目录；旧版 `<id>.json` / `<id>.usage.json`、旧 `raw/`、`wiki/core.md`、`wiki/topics/`、`wiki/sources/` 布局以及旧核心手册名 `CLAUDE.md` 首次读取自动改名迁移为 `MoE.md`，原正文不丢失）。完整专家 = **llm-wiki 架构骨架 + skills 技能补充（受控注入）**，以 `MoE.md` 作为给 LLM 的统一操作手册与规则；专家页也只保留 `知识底座 / 索引演化 / 门控治理` 三个 tab：
  - **① 知识底座（`weiwenlan/llm-wiki` 协作层 + skills 补充）**：四层单向协作模型 `sources/ → notes/ → wiki/ → schema(MoE.md)`：
    - `sources/`：不可变原始证据 + `manifest.json`（SHA-256 锁定；同名同内容幂等复用，同名不同内容另存 `name-2.md` 不覆盖原件）。
    - `notes/`：AI 起草/复盘的协作笔记层，全部带 provenance frontmatter（`authorship: AI|HUMAN|HYBRID`、`provenance.sources` 证据引用、`read_status`、`review_required`、`human_reviewed_at` 等）；AI 写入一律 `review_required: true`。
    - `wiki/`：`concepts/` `entities/` `comparisons/` + 系统维护的 `index.md` `_log.md` `_graph.json`；只接收**已人工确认**（`review_required: false`）的笔记经 `POST /api/experts/wiki/compile` 编译而来（编译产物仍保留溯源链并默认待审）。
    - `schema`（`MoE.md` + `schema/`）：`MoE.md` 是给 LLM 的核心操作手册与最高优先级规则，常驻系统提示（旧 `CLAUDE.md` 自动改名并兼容读写归一化）；**只允许人工明确编辑**（`updateExpertData` 带 `baseVersion` 乐观锁）或**人工采纳修订提案**修改，AI 自训练绝不直写 `MoE.md`（无 LLM 时教训只写 `notes/lessons.md` 待审，LLM 候选只生成修订提案）。`schema/skills.json` 登记人工挂载的补充技能名（属于 schema 配置，仅人工可写）。
    - **skills 技能补充（`skill-supplement.ts`）**：挂载上限 6 个；运行时最多取前 3 个技能、每个截取 1400 字，剥离「先加载技能 / 调用 skill_*」路由指令后拼成 `## 技能补充` 段，注入顺序严格为 **`MoE.md 核心手册` → `技能补充` → `ERM 检索到的相关知识`**，并显式声明与核心手册冲突时一律以 `MoE.md` 为准；不开启 `skill_*` 工具、不按 triggers 自动叠加（对话 `chat.ts`、子智能体 `launch.ts`、自治任务 `missions/runner.ts` 三处一致）。也可把技能原文一键导入 `sources/` 不可变证据并生成 `notes/` 待审笔记，走 llm-wiki 沉淀闭环。实现见 [experts/skill-supplement.ts](desktop/backend/experts/skill-supplement.ts)。`wiki/_meta` 不再使用，运行时治理数据存 `governance/`（`usage.json` `audit.json` `proposals.json`）。其余实现见 [experts/wiki.ts](desktop/backend/experts/wiki.ts)、[experts/wiki-migrate.ts](desktop/backend/experts/wiki-migrate.ts)、[experts/provenance.ts](desktop/backend/experts/provenance.ts)、[experts/wiki-graph.ts](desktop/backend/experts/wiki-graph.ts) 与 [experts/wiki-workflows.ts](desktop/backend/experts/wiki-workflows.ts)。
  - **② 索引演化引擎（ERM）**：根目录 `index.json` 作为 KeyStore 只存 `notes/` 与 `wiki/` 文档的检索入口（`slug = doc.path`、`layer`、检索键、权重/命中/正确/错误统计），**绝不改正文**。**正确性门控**：标题键与正文显式标记术语（加粗/行内代码/引号）直接准入，其余键需在至少 2 份文档中出现。**真·选择性归因**：运行时 `retrieveExpertWiki()` 按 KeyStore 检索命中（最多 3 篇 / 预算 2500 字，未确认笔记标注「（AI 草稿，未经人工确认）」）并返回实际注入的 `retrieved` 路径列表；对话收尾 `recordExpertUsage` 把 `retrieved` 传给 `attributeExpertUsage`，**只对实际检索注入的条目调权**（`success +0.1`、`fail`/`corrected` 降权，`retrieved: []` 不动任何权重），不再靠输出文本模糊匹配伪造归因。**渐进演化** `evolveExpertIndex()` 支持按文档增删同步（自动同步不衰减）与手动全量演化（权重衰减）。实现见 [experts/index-evolution.ts](desktop/backend/experts/index-evolution.ts) 与 [experts/launch.ts](desktop/backend/experts/launch.ts)。
  - **③ 治理边界（Quipu 式写时门控 + 治理工具）**：`write-gate.ts` 是所有业务写入的**唯一门**（`wiki.ts` 只做物理存储），三防线：
    1. *preflight 路径与角色*：`normalizeVaultRelPath`（NFC、拒 `..`/绝对路径）+ `resolveVaultRole`；`sources/` 不可经通用门改、`wiki/index.md|_log.md|_graph.json` 系统保留、`MoE.md` 须 `actor==='human' && explicitHuman===true`；
    2. *Quipu 证据核验*：`verifyEvidenceRefs` 要求派生记忆必须带证据且每条引用真实存在（`sources/` `notes/` `wiki/` `MoE.md` `governance/usage.json`），伪造证据直接拒写；冲突不静默覆盖——已确认文档被 AI 写时保留原正文并追加 `## AI 补充（待人工确认）` 段；AI 修改 HUMAN 稿标 `HYBRID` 永不降级为纯 AI；审核锁 `reviewLock` 开启时拦截 AI 写 notes/wiki；
    3. *provenance 单一写门 + 遗忘传播*：AI 写强制 `review_required: true`，人工确认评审（`POST /api/experts/review`）清标记；人工删除文档后同步重建目录/图谱并清理 KeyStore 条目（遗忘传播到索引）。另保留审核锁、版本校验 `verifyExpertIntegrity`（`MoE.md` 哈希）、修订提案 `proposals.json`（采纳前 `baseVersion` 冲突校验）与 `audit.json` 审计日志。实现见 [experts/write-gate.ts](desktop/backend/experts/write-gate.ts) 与 [experts/governance.ts](desktop/backend/experts/governance.ts)。
  - **④ OKF v0.3 记忆层（借鉴 knowledge-compiler）**：把「专家做过什么、学到什么」从临时笔记升级成**可校验、可修订、可追溯**的知识库，格式严格对齐 Open Knowledge Format 0.3——frontmatter（`title/type/description/created/updated/tags/status(draft|stable|deprecated)/superseded_by/stale_after/sources[]/generated{by,at}/verified[{by,at}]/aliases`）、保留文件（根 `index.md` 带 `okf_version: "0.3"`、`purpose.md`、`wiki/**/index.md`、`log.md`）、认知边（`x-kc-supersedes / contradicts / corroborates / extends / complements`）。模块：`okf-types.ts`（frontmatter 编解码 + **信任时效 fail-closed**：只有 `verified[].at >= generated.at` 的确认才算数，正文变更必须 bump `generated.at` 让旧确认自动失效）、`okf-vault.ts`（四层拓扑 + 索引重建 + 变更日志）、`okf-lint.ts`（严格只读审计，30+ 错误码）、`okf-query.ts`（**多字段 Okapi BM25**：`k1=1.5/b=0.75`，字段权重 title 3.0 / aliases 2.5 / tags 2.0 / headings 1.5 / body 1.0；**1-hop 认知边权重** supersedes .85 / contradicts .48 / corroborates .42 / extends .38 / complements .28；deprecated 页自动提升替代者并产出告警）、`okf-correct.ts`（**三态事实修订**：AUTHORITATIVE 改权威页 / RESTATEMENT 改转述 / HISTORICAL 原文不动，默认只出 plan 与 diff，`apply` 后 SHA-256 CAS 原子写）、`okf-distill.ts`（任务经历 → 证据固化 → 查重 → 写 `notes/` 待审 → 重建索引，**绝不直写 wiki**）、`okf-routes.ts`（`/api/experts/okf/*`）、`moe-snapshot.ts`（`MoE.md` **事件驱动快照**：人工确认 / 事实修订 / 草稿编译时刷新「当前状态快照」段，内容未变则不写新版本，人工覆盖（`manual_override`）保留人工内容只追加待确认更新）。运行时注入改为**渐进式披露**：根 `index.md` 约 500 token 目录锚点 + 1-hop/2-hop 链接遍历，取代旧的全量检索。
- **加载使用（启动规格）**：[experts/launch.ts](desktop/backend/experts/launch.ts) 借鉴 Orca 的 `AcpLaunchSpec`，把每位专家抽象成统一的「可派发智能体规格」`ExpertLaunchSpec`（系统提示=内化手册、`allowedTools` 白名单、`model` 覆盖、派发名 `expert:<id>`），目录 `listExpertLaunchSpecs()` / `expertLaunchSpecFor()` 供上层按 id 查表加载。`GET /api/experts/launch` 返回目录与规格；`agent` 工具支持 `subagent_type="expert"` + `expert_id` 或 `subagent_type="expert:<id>"` 把专家作为独立子智能体派发（注入内化手册、按 `allowedTools` 限制工具、可覆盖模型）；任务运行中同样装配 `agent` 工具，`mission_spawn` 的子任务默认继承父任务 `expertIds`，也可用 `expert_ids` 单独指定。
- **运行时**：会话配置 `expert_id`（前端 `config.expertId` 单一字段）。命中专家时：
  - 系统提示由 `buildExpertSystemPrompt()` 直接拼入「内化专家 + 内化手册」；
  - 不再按 `active_skills` / triggers 叠加技能摘要（单一专家，旧字段被忽略），日志 `[expert] active: <name> v<N> | internalized <chars> chars`；
  - 请求工具集过滤掉全部 `skill_*` 路由工具（避免“什么都要找 skills”与每技能一个工具 schema 的上下文膨胀），其余通用工具照常可用；
  - 专家手册属于 system 消息，上下文压缩（保留 messages[0]）后依旧生效。
- **回退兼容**：`expert_id` 为空或专家不存在时回到旧的多技能模式（`active_skills` + triggers + `skill_*` 工具）；找不到专家会打印 `[expert] 未找到专家（回退旧技能模式）`。
- **UI**：设置面板「技能」页改为「专家」page（[SkillTab.tsx](desktop/src/components/settings/SkillTab.tsx)）：逐个技能「内化为专家 / 重新内化」、「设为当前专家」、「用对话进化」（可选 notes）、查看手册、回滚历史版本；原启动向导组件仍保留在 `src/components/setup/`，但不再在启动时自动弹出（模型/角色/记忆/专家统一在设置面板配置）。

### 2.4.1 三层记忆分离（专家全局 / 项目 / 任务）

记忆按作用域分成三层，互不混写、各自沉淀：

| 层 | 落盘位置 | 职责 | 注入时机 |
| --- | --- | --- | --- |
| 专家层（全局） | `~/.moe/experts/<id>/`（OKF v0.3） | 跨项目通用的专业能力与知识 | 系统提示（由 harness 记忆策略控制） |
| 项目层（工作区） | `<workspace>/.moe/` | 这个项目自己的约定、决策、真相（可入 git，随项目走） | 任务提示（由 harness 记忆策略控制） |
| 任务层（单任务） | `~/.moe/missions/<id>.json` 与 `vaults/<id>/` | 本次任务的状态、人设与轨迹 | 任务提示（恒开） |

项目层实现见 [projects/project-memory.ts](desktop/backend/projects/project-memory.ts) 与 [projects/project-distill.ts](desktop/backend/projects/project-distill.ts)：
- 保留文件 `INDEX.md`（锚点，带 `okf_version: "0.3"`）、`TRUTH.md`（已确认的项目真相）、`journal.md`（追加日志）、`notes/`（条目）、`history/`（旧版本归档，不改写历史）。
- **写门同构**：AI 只能写 `notes/` 待审草稿（`review_required: true`、无有效 `verified`），绝不直写 `TRUTH.md`；人工确认后 `decision` / `constraint` 类条目升格进项目真相。正文变更时推进 `generated.at` 使旧确认失效（fail-closed，与 OKF 信任时效一致）。
- **检索**：与专家层同参的多字段 Okapi BM25 + 渐进披露注入（`TRUTH → INDEX → 命中`），待审草稿降权、deprecated 页降权；写入前查重区分 `exists / probable / unknown`；路径穿越与绝对路径一律拒绝。
- **事件驱动蒸馏**：里程碑通过 / 任务完成时，从任务记忆抽取「离开这个任务后仍对本项目管理」的条目（`decision` 恒入，`fact/lesson/preference` 需提到项目路径或模块名），写入项目层待审草稿。
- **工具与策略**：`project_remember / project_recall / project_truth` 三个工具；harness 的 `memory` 组件改为层数组（任务层恒开，额外注入 `expert` / `project`），工程实现 profile 优先注入项目层。

### 2.5 自治专家（Mission）：给目标 + 验收结果，自动持续做到完

> 一句话：**用户只给一个目标和一个验收结果，专家围绕目标自己想办法、自己多轮推进，必要时自己查资料；只有确实需要本人（密钥/付费/拍板）才来问**。设计文档见 [2026-12-19-autonomous-expert-design.md](docs/superpowers/specs/2026-12-19-autonomous-expert-design.md)。

- **任务模型**（`backend/missions/types.ts`）：`Mission` = 目标 `objective` + 验收合同 `acceptance`（`outcome` 唯一终态、`verification` 证明方式、`constraints`/`boundaries`/`stopWhen`、确定性验收命令 `gates`、是否启用 LLM 判定 `judge`）+ 计划 `schedule`（`once` 持续做到通过 / `self-paced` 自定步调指数退避 / `interval` 固定间隔 / `cron` 定时）+ 预算 `budget`（`maxTurns` 默认 100、`deadline`）+ 权限档位 `permissionTier`（`readonly` / `workspace` 默认 / `full`）。
- **闭环**（`backend/missions/runner.ts`）：一轮 = 独立会话 `runTurn`（不污染聊天）→ 工具事件落盘 → **阻塞型 escalation 短路** → 确定性 Gate 先于 Judge（`gates.ts`：shell 退出码 0 通过；`frozenPaths` 首次建 sha256 快照，之后每次执行前后校验，改验收物直接判失败；输出尾部 ≤3KB 回灌下一轮；连续失败达 `retries` 默认 3 次自动暂停）→ `judge.ts` LLM 判定（`done/continue/wait/needs_user/blocked`，不可用/不可解析 fail-open 为 continue）→ 按判定写状态与 `nextRunAt` → webhook 通知（`MOE_MISSION_WEBHOOK` 或配置 `missionWebhookUrl`）。
- **状态机**：`draft → active → running → active/done/needs_user/paused/blocked`；`once` 任务判定 `done` 即完成，周期任务 `done` 后按计划等下一次；预算/截止时间/连续 gate 失败自动 `paused`；模型/工作区预检失败 `blocked`。
- **最小打扰的升级**（`resource_request` 工具 + `/api/inbox`）：只有账号密钥、付费、真人操作或必须二选一才发起请求，带 `question/tried/steps/kind/blocking`；阻塞型进入 `needs_user` 等用户回复（`POST /api/missions/:id/respond`，回答注入下一轮提示），非阻塞型记入收件箱并继续走别的路径。
- **任务内自管理工具**（`tools/mission-tools.ts`）：`mission_create`（对话里开任务，任务运行中过滤防嵌套）、`mission_update`（追加验收项 `add_subgoal` / 写跨轮游标 `set_notepad` / 登记交付物 `add_artifact` / 改验收说明 / 记录里程碑 `add_milestone` / 写长期记忆 `set_memory`·撤销整理 `undo_memory` / 管理事件触发规则 `add_trigger`·`remove_trigger`）、`mission_spawn`（把目标拆成多个并行子 Agent，支持按子任务覆盖 `base_ref`/`model`/`temperature`，见下）、`mission_report`（子 Agent 结构化回执：`outcome=succeeded|failed` + `summary` + `files`，新回执覆盖旧回执）、`mission_ask`（子任务向父任务提问，可带选项、默认阻塞）、`mission_answer`（父任务回答子任务提问，可 `deny` + `reason` 给替代做法）、`mission_gate`（决策门：`create` 阻塞自己等待裁决 / `resolve` 裁决，首个裁决生效，重复不同答案报 `answer_conflict`）、`resource_request`（向用户升级）。任务运行时 `ask_user`/`cron_*`/plan/`mission_create` 不可用；工具对任务的改动在轮末重新读取合并，不会被运行态回写覆盖。
- **资源自给（M3）**（`tools/resource-tools.ts`）：专家在任务/对话里可自己补齐能力，不必事事问用户——`skill_manage`（`list/create/update/delete` 管理用户技能，写 `~/.moe/skills/<name>/SKILL.md`，`MOE_USER_SKILLS_DIR` 可覆盖；创建/修改后自动注册 `skill_<name>` 工具）；`skill_install`（从 Git 仓库浅克隆或直接抓取 `SKILL.md` 直链安装到用户技能目录，仅允许 `http(s)://`/`git@`/`ssh://`；安装前静态扫描：可执行文件/符号链接/`curl|sh`/`iex`/PowerShell 编码命令/base64 管道执行/`rm -rf /` 判高风险直接拒绝，`child_process`/读取凭据环境变量判中风险提示；上限 300 文件 / 5MB，默认不覆盖同名技能，`overwrite=true` 才替换）；`mcp_install`（`add/remove/list` 把 MCP server 写入 `~/.moe/mcp.json` 或 `<工作区>/.moe/mcp.json` 并立即连接注册 `mcp-<name>-*` 工具，启动命令限 `npx/uvx/node/python/python3/uv/bunx/deno`）。用户技能目录与内置 `skills/` 合并加载（同名用户覆盖内置），聊天触发、专家内化、`/api/skills` 与 `skill_*` 工具均生效。
- **入站 webhook 触发任务**（M2 尾巴）：`POST /api/missions/:id/trigger`（body `{ event?, payload?, source? }`）与通用 `POST /api/webhook`（body `{ mission_id, event?, payload?, source? }`）——记录 `trigger` 事件、把事件写入 `notepad.pending_trigger` 并把 `nextRunAt` 拉到当前时间，由调度器下一 tick 立即跑一轮；本轮提示词自动附带「外部事件触发」块（事件名/来源/时间/载荷），消费后清除避免重复。仅 `active`（或正在 `running`）任务可触发，`paused/draft/blocked/needs_user/done` 返回 `ok:false` 并提示先 `activate/resume`。
- **内置 OCR（Xiaomi-OCR-0）**（`tools/ocr.ts`）：借鉴官方 `Xiaomi-OCR-0` 仓库的 MCP 实现，把提示词（整页 Markdown / OTSL 表格 / LaTeX 公式）、解码参数（`temperature=0`、`top_p=0.8`、`repetition_penalty=1`、`enable_thinking=false`）、Ollama 非思考模板与**仅本机回环端点**约束移植为 MoE 原生工具：`ocr_status`（连通性 + 安装提示）、`ocr_image`、`ocr_kie`、`ocr_vqa`；推理由本机 SGLang / vLLM（`http://127.0.0.1:8000/v1`）或 Ollama（`longwayxu/xiaomi-ocr-0:bf16`，约 1.8GB）提供，图片不上传云端。设置 → OCR 可配置端点/模型/输出上限并直接上传图片识别；模型未启动时工具返回安装命令，不影响其他功能。配置持久化于 `~/.moe/ocr.json`（`MOE_OCR_BASE_URL` / `MOE_OCR_MODEL` / `MOE_OCR_BACKEND` / `MOE_OCR_MAX_TOKENS` 可覆盖）。
- **模型中心（主 tab）**（`pages/ModelPage.tsx` + `components/models/LocalDeploy.tsx` + `ModelGuide.tsx`）：顶部模式栏新增「模型」，与「专家」同级，分「模型列表 / 本机部署 / 本地运行时 / OCR 识别 / 选型指南」五个分区（本机部署与 API 添加的模型统一进入「模型列表」，列表里点选哪个就使用哪个）。**本机部署**（后端 `backend/models/local-deploy.ts`，路由 `GET /api/local-model/probe`、`/status`、`POST /api/local-model/deploy`、`/stop`）自动探测 GPU/显存/CUDA/CPU/内存/磁盘与 Ollama 运行时，按硬件算出「全显存 / 混合卸载 / 内存不足」并推荐最匹配的本地模型（4GB 显存首推 `qwen3.5:4b-q4_K_M`，对应 Hugging Face `unsloth/Qwen3.5-4B-GGUF`，Q4_K_M 2.55GB、原生文/图/视频多模态与 262K 上下文，附 `hf-mirror.com` 镜像直下链接）；一键执行 `ollama serve` + `ollama pull`，成功后自动写入 `config.models`（模型列表）并设为当前使用（端点固定 `127.0.0.1:11434/v1`，模型标签严格白名单，只停止由 MoE 启动的服务进程）。同时支持**完全免安装加载**：把 `llama-server.exe` 放 `E:/moe-local/llamacpp/`、GGUF 权重放 `E:/moe-local/models/`（可用 `MOE_PORTABLE_DIR` 覆盖根目录），后端 `backend/models/portable-deploy.ts` 与 `GET /api/portable-model/probe`、`POST /api/portable-model/start|stop` 自动探测并按 4GB 显存默认 16K 上下文、全层 GPU 卸载启动 `127.0.0.1:8080/v1`，一键加入模型列表并设为当前使用。本地运行时提供 Ollama / llama.cpp / vLLM / LM Studio 预设，可一键写入 `config.models` 并切换为当前模型（端点限定 `127.0.0.1`），命令可一键复制；选型指南写明 Xiaomi-OCR-0 的 llama.cpp 量化选择（`model-q4_k_m.gguf` ~517MB 推荐，`model-q8_0.gguf` ~795MB 精度更高，`mmproj-f16.gguf` ~198MB 必需）与启动命令，以及 `BAAI/bge-m3` embedding 的维度/长度与独立 llama.cpp 端点命令。**图片检索需要三模型分工**：Xiaomi-OCR-0 提取图中文字、Qwen2.5-VL-3B-Instruct（`Q4_K_M` + `mmproj-f16`，约 2.1GB，`--port 8082`）理解画面并生成中文描述、`BAAI/bge-m3` 把描述与正文统一编码入索引——BGE-M3 是纯文本模型，无法直接处理图片。MoE 当前尚未接入向量检索，以上先提供选型与启动方式。
- **存储**（`backend/missions/store.ts` + `index-db.ts`）：`~/.moe/missions/<id>.json`（原子写，唯一真相源）+ `<id>.jsonl`（append-only 事件流：`status/turn_start/tool/turn_end/gate/verdict/escalation/artifact/spawn/milestone/notify/permission/trigger/error/report/ask/decision/memory/suggestion/workspace`）；`MOE_MISSIONS_DIR` 可覆盖目录。Node 22 的 `node:sqlite` 可用时同步维护 `<missionsDir>/missions.sqlite` 镜像（`missions`/`mission_events` 表），`GET /api/missions/stats` 读索引统计、`POST /api/missions/reindex` 从 JSON 全量重建；不可用（Electron 内置 Node 20）或 `MOE_MISSIONS_SQLITE=0` 时自动降级按 JSON 统计。
- **多 Agent 协作契约（仿 Orca）**（`backend/missions/coordination.ts` + `prompts.ts`）：子任务系统提示注入 `WORKER_CONTRACT`（结束前必须 `mission_report`、需要拍板用 `mission_ask`、关键决策建 `mission_gate`），派生子任务的父任务注入 `COORDINATOR_CONTRACT`（用 `mission_answer` / `mission_gate resolve` 处理子任务请求，汇总以回执为准）；提示中带 `mission contract v2` 版本号，`GET /api/missions/guide` 返回同版本的中文协作指南（工具语义、事件类型、触发规则）。子任务 blocking 提问或决策门待裁决时进入 `waiting` 并**立即唤醒父任务**（不必等其他兄弟子任务），父任务回答/裁决后子任务自动恢复；根任务的决策门进入 `needs_user` 等用户裁决（`POST /api/missions/:id/gates/resolve`），子任务提问也可由用户通过 `POST /api/missions/:id/ask-answer` 回答。
- **记忆分层与只读巡检**（`memory.ts` + `lookaround.ts`）：任务记忆分 `persona`（人设与约束）与 `notes`（事实/偏好/教训），临时进度仍写 `notepad`；`POST /api/missions/:id/memory/upkeep` 让模型归并去重，整理前把旧值存入 `memory.previous` 快照，`POST /api/missions/:id/memory/undo` 可撤销；`POST /api/missions/:id/lookaround` 只读巡检（不调用工具、不改工作区）生成最多 3 条下一步建议写入 `suggestions`，可采纳（转 `subgoal`）或忽略；daemon 启动 `startMissionMaintenance()` 定时执行（默认每小时，`MOE_MISSION_MAINTENANCE_MS` 可调；记忆整理到期条件为脏且距上次 ≥12 小时，巡检间隔 4 小时，启动 2 分钟后补跑一次）。
- **Harness 组件化（按任务类型选型，借鉴 harness2）**（`backend/harness/`）：模型权重固定，改「上下文构造 + 工具接口 + 记忆 + 子 Agent」四条路——**不换模型也能提小模型效果**。① **profile 选型**（`registry.ts`）：`writing` 长篇创作 / `research` 调研核实 / `code` 工程实现 / `general` 通用，按任务目标文本自动匹配，也可用创建参数 `harness_profile` 显式指定（落盘在 `Mission.harnessProfile`，显式值优先）；每个 profile 绑定一段窄提示规范、一份工具白名单、一组确定性检查器、一条记忆策略（层数组：任务层恒开，额外注入 `expert` / `project`；工程实现优先项目层，见 §2.4.1）。② **工具面收窄**（`runner.ts` 的 `getMissionTools`）：按白名单裁剪工具，`HARNESS_CORE_TOOLS`（任务协调 + 文件读写 + 记忆工具）恒保留，收窄后不得低于核心集（防卡死）；`general` profile 不收窄。③ **确定性检查器**（`checks.ts`）：`output_exists`（产出真的落盘）、`word_count`（按当前里程碑验收标准抽字数阈值，如「至少 500 字」，统计时排除真相/设定文件）、`truth_file_present`（长篇创作需要真相文件）、`citation_present`（结论可指到 URL 或工作区文件）——**能程序判定的验收项一律程序判定，不交给模型自评**；硬性失败直接退回「继续推进」并附修复指引，软性失败只作建议，两者都注入下一轮续跑提示（`prompts.ts` 的「上一轮确定性检查未通过」块）。④ **复盘**（`usage.ts`）：每轮把「选了哪个 profile / 检查器表现 / 判定结果」写入 `~/.moe/harness/usage.jsonl`（`MOE_HARNESS_DIR` 可覆盖），可按 profile 汇总通过率与高频失败项，供后续调整选型与检查器配置。API：`GET /api/harness/profiles`、`POST /api/harness/select`、`GET /api/harness/usage`。
- **事件触发自动化**（`events.ts`）：任务可声明 `triggers: [{ event, source? }]`（`mission_update add_trigger` 或创建/修改任务时传入），规则支持精确匹配、`github.*` 前缀通配与 `*`；`POST /api/events` 投递任意事件，`POST /api/webhooks/github` 按 `X-GitHub-Event` + `action/conclusion` 归一化（如 `github.pull_request.opened`、`github.check_run.failed`、`github.workflow_run.passed`、`github.push`）后按规则唤醒所有匹配的 `active/running` 任务（暂停/未声明规则的任务不受影响）。
- **daemon 端点所有权协议**（`transports/endpoint-ownership.ts`）：POSIX 套接字先绑定私有名 `.p<hex>`，再 `link` 到规范名；`EEXIST` 时连续两次探活，只有 `refused`/`missing` 才 `rename` 原子接管，`connected`/`unknown`（超时、EPERM）一律放弃；失败只清理自己的私有名，绝不删除别人的规范端点；Windows 命名管道由系统保证独占，直接 listen。`pipe.ts` 已接入该协议。
- **无人值守调度**（`backend/missions/scheduler.ts`）：daemon 启动即 `startMissionScheduler()`，每 `MOE_MISSION_TICK_MS`（默认 5000ms）扫描到期 `active` 任务，并发上限默认 4（`MOE_MISSION_MAX_CONCURRENT` 可调），任务级 `inFlight` 防重入；重启后按 `nextRunAt` 恢复。
- **关键里程碑时间线**（`backend/missions/milestones.ts`）：任务可定义 `milestones`（`{ id, label, stage, kind: words|money|manual, target?, unit? }`）；轮末扫描工作区统计字数（读写作计划 `02-写作计划.json` 的 `wordCount` 或扫 `*.md`）、收入（读 `收入证据.md` 的「累计/总收入」），跨阈值自动写 `milestone` 事件并去重；无法自动推断的节点（第一个读者、第一次赚钱、开始发布等）由专家用 `mission_update(action=add_milestone, label, stage)` 主动打点；创建任务自动记「创建专家任务」。前端时间线默认只显示里程碑 + 关键状态，技术事件可展开。
- **多 Agent 并行编排**（`backend/missions/subtasks.ts` + `mission_spawn` 工具）：仿 Orca 的并行模式——父任务把目标拆成多个子任务（独立 Mission，`parentId` 指向父任务），每个子任务自动获得独立工作区：父工作区是 git 仓库时用 `git worktree add -b moe/<child>` 建独立 worktree 与分支（位于 `~/.moe/worktrees/<parent>/<child>`，`MOE_WORKTREES_DIR` 可覆盖），记录起点提交 `base_ref`（缺省 HEAD，可为分支/commit），共享 `node_modules`/`.cache`（Windows junction / POSIX symlink），按 `.worktreeinclude` 复制 gitignored 文件（仅字面路径，拒绝绝对路径与 `..`）；非 git 工作区复制独立目录副本（`mode=copy`，排除依赖/缓存/构建产物）；都失败才回退共享父目录并给出警告。子任务由调度器并行推进（并发默认 4），父任务派发后进入 `waiting` 并跳过 gate/judge；子任务全部落定后自动唤醒父任务（`nextRunAt` 拉到现在，子任务结果摘要优先使用 `mission_report` 回执，写入 `notepad.children_summary` 并注入下一轮提示）由父任务汇总/合并。子任务禁止继续派生（最多两层）。`POST /api/missions/:id/cleanup` 清理子任务独立工作区：worktree 有未提交改动时保留并记录 `workspace/remove_failed` 事件（可清理后重试），成功后清理残留的共享链接与复制文件。
- **后台服务常驻 + 开机自启**（M2 服务化）：daemon 启动写入 `~/.moe/server.json`（`pid/mode/pipe|port/token/tag/startedAt`，`MOE_SERVICE_STATE_PATH` 可覆盖），Electron 以 `detached` 方式拉起 daemon 且退出时**不再结束它**——关闭桌面端后任务继续自动运行；再次打开桌面端时若 `server.json` 中 pid 存活且构建标签一致（`版本:daemon.js mtime`）则直接复用（等待管道就绪），否则结束旧进程并启动新 daemon；看门狗在应用运行期间异常退出 1s 后拉起；日志写 `~/.moe/logs/daemon.log`（>5MB 轮转）。`--hidden` 模式（开机自启调用）只确保后台服务就绪后退出、不创建窗口。专家页左下角显示后台服务状态并可切换「开机自启后台服务」：Windows 写 `HKCU\...\Run`（打包态指向 `MoE.exe --hidden` 包装器）、macOS 写 `~/Library/LaunchAgents/com.moe.app.service.plist`、Linux 写 `~/.config/autostart/moe.desktop`。自动更新安装前先停后台服务（`before-quit-for-update`），避免 Windows 下运行中的 exe 锁文件；手动停止用 `npm run service:stop`。
- **HTTP token 鉴权**：`daemon --port 8720 --token <t>` 或 `MOE_HTTP_TOKEN=<t>` 开启后，除 `/api/health`、CORS 预检与静态页面外的所有 `/api/*` 请求必须携带 `x-moe-token: <t>` 或 `Authorization: Bearer <t>`，否则 401（token 同时记入 `server.json`）；默认未设置 token 时保持本地开发零配置。
- **M4 跨端**（daemon 托管 Web 面板 + 消息网关）：`backend/web-static.ts` 由 daemon 直接托管 Vite 构建产物（`dist/`），`GET /` 与 SPA 路由返回页面、`/assets/*` 长缓存，路径穿越防护；前端 `api.ts` 的 API 基址在 daemon 托管下自动走同源（Vite dev 仍打 127.0.0.1:8720），`?token=<t>` 首次访问写入 localStorage 并自动注入后续请求 header。远程访问用 `daemon --port 8720 --host 0.0.0.0 --token <t>`（非回环监听强制要求 token，否则拒绝启动），浏览器打开 `http://<服务器>:8720/?token=<t>` 即与桌面端看到同一批任务。`gateway/`：`webhook.ts` 按 URL 识别企微/钉钉/飞书/ntfy 并适配 payload（`missionWebhookUrl` 或 `missionWebhooks` 数组 / `MOE_MISSION_WEBHOOK`），`telegram.ts` 走 Bot API 长轮询，入站命令 `/goal` `/list` `/status` `/pause` `/resume` `/run` `/respond` `/help` 复用 router.dispatch，任务通知广播到 Telegram（配置 `telegramBotToken`/`telegramChatId` 或 `MOE_TELEGRAM_TOKEN`/`MOE_TELEGRAM_CHAT_ID`）。按用户决定不做 Docker。
- **权限**：`readonly` 走 `plan` 只读集；`workspace`/`full` 走 `bypass` + 自动响应（`full` 放行全部 ask，`workspace` 仅额外放行资源自给类 `skill_install`/`mcp_install`，其余 ask 拒绝），硬规则（危险命令/路径越界/免疫目录）任何模式不可绕过；每次自动决策写 `permission` 事件。
- **UI**：对话/工作/专家/协作四模式（[ChatPage.tsx](desktop/src/pages/ChatPage.tsx) 顶部切换），[ExpertPage.tsx](desktop/src/pages/ExpertPage.tsx)：左栏任务列表 + 待回复收件箱；右栏详情（状态/立即运行/暂停/继续/删除、escalation 回复卡片、验收合同与 gate 结果输出、追加验收项、最近一轮判定与回复、交付物、notepad、**关键里程碑时间线**（默认只显示创建/立项/开写/发布/字数与收入阶梯等里程碑，技术事件可展开）；新建向导只需写一句话目标，可点「AI 补全验收标准」由 `draft-contract` 扩成完整合同，再选推进方式/预算/权限档位。[CollabPage.tsx](desktop/src/pages/CollabPage.tsx)：仿 Orca 的多 Agent 协作工作台——左栏 Agent 列表（按等你回复/进行中/已完成/已停止分组、搜索）+ **关系视图**（当前选中任务「管理它的 / 它管理的 / 同级」可点击跳转），中间多个可并排的 Agent 面板（目标卡、**子任务提问卡**（选项一键回答/自定义回答/拒绝）、**决策门卡**（选项或自定义裁决、已裁决显示结果）、**结构化回执卡**（outcome/summary/files）、**工作区隔离卡**（worktree 分支/起点/共享/带入/警告 + 清理按钮）、**记忆与巡检卡**（人设/记忆摘要、整理、撤销、巡检、建议采纳/忽略、事件触发规则）、模型/推理档覆盖标签、里程碑进度、子 Agent 列表、最近回复、活动流 + 立即运行/暂停/继续 + 回复输入框），底部状态栏，接真实任务数据每 4 秒刷新；有待回答提问/未裁决决策门的任务置顶并计入「等你回复」。

---

### 2.6 小说数据库与本地模型微调（主 tab「数据库」+「微调」）

按职责拆成两个独立主 tab，通过共享勾选集（勾选的小说即微调语料来源）衔接：

- **主 tab「数据库」**（[DatabasePage.tsx](desktop/src/pages/DatabasePage.tsx)）：资产管理，不依赖微调。后端 `backend/finetune/novel-db.ts` 让每本小说一个 txt 落盘 `~/.moe/novels/books/<id>.txt`（可由 `MOE_NOVELS_DIR` 覆盖），`index.json` 为元数据真相源、`novels.sqlite` 为可选检索镜像。支持多选文件 / 本机绝对路径导入、UTF-8 BOM / 严格 UTF-8 / GB18030（兼容 GBK）自动识别、sha256 去重、字数与段落统计、分页预览、正文检索、删除与微调语料勾选。
  - **技术栈选型**：daemon 由 Electron 33 的 `process.execPath` 启动（内置 Node 20，无 `node:sqlite`），故打包态自动降级为 JSON 扫描；<100 本足够。上百本 recommended 栈为 **SQLite + FTS5 trigram + 原文 txt 落盘，引擎用 `sql.js`（WASM）统一开发态与打包态**——零原生模块、无需 rebuild Electron ABI、FTS5 trigram 支持中文子串检索；不用 `better-sqlite3`（原生扩展与打包/签名冲突），不直接依赖 `node:sqlite`（除非升级 Electron 到 35+）。
- **主 tab「微调」**（[FinetunePage.tsx](desktop/src/pages/FinetunePage.tsx) + [api-finetune.ts](desktop/src/api-finetune.ts)）：锁定**本机部署的模型**（`config.models` 中 `127.0.0.1` 条目，默认 `Qwen3.5-4B-Q4_K_M.gguf`），串起语料生成与 LoRA 训练：
  - **环境探测**（`backend/finetune/environment.ts`）：检查 llama-server `--lora` 能力、NVIDIA 显存、Python / PyTorch+CUDA、LLaMA-Factory（`python -m llamafactory.cli` 或 `MOE_LLAMAFACTORY_DIR` 源码目录）、HF 缓存与小说数量，逐项给出修复建议与安装命令。**量化 GGUF 是推理文件，不能直接训练**：LLaMA-Factory 使用对应 HF 未量化原权重，产出的适配器仍由现有 llama-server 通过 `--lora` 加载。
  - **训练策略：先 CPT，后积累真实对话做 SFT**。当前默认只生成 CPT 数据集学小说文风；等日常对话与指令积累足够，再从真实会话抽取 SFT 数据喂给模型。
  - **数据集生成**（`backend/finetune/trainer.ts`，严格按 [LLaMA-Factory](https://github.com/hiyouga/LLaMA-Factory) 规范）：
    - `CPT` 继续预训练：按段落边界切块，直接产出 **txt**（每块一行文档），在 `dataset_info.json` 注册 `columns.prompt = "text"`，只学习小说正文的文风与设定。
    - `SFT` 指令微调：产出 **OpenAI messages 格式** `.json` 数组，每条样本三角色——`system` = 咱们的内化专家（`schema/expert.json` 的 `prompt`，UI 可选专家）、`user` = 指令、`assistant` = 回答或小说正文；在 `dataset_info.json` 注册 `formatting: sharegpt` + `columns.messages = "messages"` + `tags(role/content/user/assistant/system)`。
    - **真实对话语料**（`backend/finetune/chat-corpus.ts`）：从 `~/.moe/sessions` 抽取干净的 `user → assistant` 轮次（自动排除工具调用、图片、错误与中断回复、过短回复，清理 `choices` 提示块），配 `system = 咱们的内化专家`，输出 LLaMA-Factory messages 数据集；页面显示可用会话数 / 轮次数 / 字数，可一键切换为当前 SFT 训练数据集。
    - 生成后可在页面预览首条样本与训练 YAML；合并写入 `dataset_info.json` 不覆盖已有数据集条目。
  - **去 AI 味精修**（`backend/finetune/deai.ts`，占位链路已就绪）：本机 4GB 显存跑不了 Unsloth bf16 LoRA 训练（`canisminor1990/train-novel` 面向 RTX 4090 24GB；该框架的训练已按其规范完整移植为下方 §2.6.1「整章文风训练」），故日常采用「其他大模型写初稿 → 本地去 AI 味」路线。内置 `soiyu/Qwen3.5-4B-Novel-DeAI-v7.3` 官方 system prompt 与 Clean-Chunk 切块（280–350 字独立块、原位还原空行排版），通过 `llama-server --lora` 挂载 129.9 MB GGUF LoRA 到现有 `Qwen3.5-4B-Q4_K_M.gguf`；推理参数 `enable_thinking=False`、`temperature 0.62`、`top_p 0.90`、`min_p 0.0`、`repeat_penalty 1.08`。LoRA 文件未下载时明确提示下载地址（`soiyu/Gaibi-Qwen3.5-4B-DeAI-Humanizer-GGUF`）与启动命令，不伪造推理结果。
  - **训练入口**：生成 `train.yaml`（`stage: pt|sft`、`quantization_bit: 4`、`quantization_method: bnb`、`finetuning_type: lora`、`lora_target: all`、`cutoff_len` 等），由 `python -m llamafactory.cli train <yaml>` 后台单任务串行执行（4GB 显存不并发），写日志、解析 loss/epoch 进度、支持取消，并列出适配器与 `--lora` 加载命令。

#### 2.6.1 整章文风训练（按 canisminor1990/train-novel 规范移植，换卡即用）

微调页第三个分区「整章文风训练」（[NovelTrainPanel.tsx](desktop/src/components/NovelTrainPanel.tsx)）把上游「命题 → 一整章正文」的数据工程与 bf16 LoRA 训练完整落地；本机 4GB 显存放不下（4B 需约 10GB、9B 约 22GB），**显存门槛由后端硬判定拒绝启动**，数据与配置先备好，换到 24GB 卡即可直接训练：

- **清洗与整章切窗**（`backend/finetune/novel-text.ts` + `novel-prepare.ts`，逐条对应 `novel_train/textutil.py`、`prepare.py`、`prompts.py`）：去网址/站点广告/求月票/本章完/作者的话/页码/分隔线，接回硬换行，合并重复行与重复章节，统一中文标点；分隔线记为场景切换；整章样本 4000–6500 字（短章合并、长章等分，切点优先分隔线 → 时间跳转 → 句末，不切在对话中间）；不到 300 条再按约 4300 字切第二遍；书尾约 5% 做验证（≥8 段留 1 段、≥20 段留 5%）；一半样本带 600 字前情，另一半只给命题。一个项目放一本目标长篇（或同一作者的几本），样本写到 `~/.moe/finetune/novel-projects/<项目>/processed/{sft/train.jsonl,sft/eval.jsonl,cpt/books.jsonl,passages.jsonl,stats.json}`；训练集只有「示例」书时拒绝开训。
- **命题反推**（`backend/finetune/novel-premise.ts`，对应 `premise.py`）：按上游提示词（60–150 字，写清人物、地点、事件、情绪与停顿处）读每段正文反推写作命题，走 OpenAI 兼容端点（本地 llama-server 需 `-c 6144` 以上，或云端 provider），后台串行、可停止、按正文 sha1 前 16 位落盘 `premises.jsonl` 断点续跑，写完自动重新切样本把命题并入 `user`。
- **训练**（`backend/finetune/novel-train.ts` + `novel-train-py.ts`，对应 `train_sft.py`、`train_cpt.py`、`presets.py`、`models.py`）：三档预设——试跑（20 步 / rank 8 / lr 2e-4 / 常数预热）、标准（2 轮 / rank 16 / lr 1e-4 / cosine / 早停 patience 2）、细读（3 轮 / rank 32）；`seq 6144`、`load_in_4bit: false`、`load_in_16bit: true`、`finetune_language_layers=True` 且**不写 `target_modules`**（Qwen3.5 32 层里 24 层是线性注意力，由 Unsloth 选全部语言层）、`completion_only_loss` + `enable_thinking=False`、超长样本丢弃不截断、回答掩码 token < 8 拒绝开训、每 1/8 步存断点并验证、`EarlyStoppingCallback` 回最低 eval_loss；CPT 走 `chunk_book` 按 token 切 2048 片段、rank 32、梯度累积 8。运行目录 `~/.moe/finetune/novel-runs/<运行名>/`（冻结当时的数据与配置），`MOE_TRAIN_NOVEL_DIR` 指向 train-novel 仓库时用其 `pixi run python` 环境，否则用指定 python；训练完给出 PEFT LoRA → GGUF LoRA（`convert_lora_to_gguf.py`）→ `llama-server --lora` 的加载命令。

### 2.7 html 世界（主 tab「html世界」）

一个自包含的单文件 HTML——画面、声音、规则全装在一个文件里，不联网也能跑——就是一个「世界」。主 tab「html世界」（[HtmlWorldPage.tsx](desktop/src/pages/HtmlWorldPage.tsx) + [api-worlds.ts](desktop/src/api-worlds.ts)）把它们收成一个本机世界列表：

- **存储**（`backend/worlds/store.ts`）：每个世界一个目录 `~/.moe/html-worlds/<id>/`（`index.html` + `meta.json`，可用 `MOE_WORLDS_DIR` 覆盖），id 形如 `w_1eca9c6b`；标题优先取 `<title>`（解码实体），没有就回退到来源文件名（`index.html` 这类通用名不算数）；单文件上限 8MB（与 HTTP 请求体 10MB 上限留余量）；空内容、非 HTML、含 NUL、路径不存在一律拒绝；id 只接受 `w_[a-f0-9]{8}`，防路径穿越。
- **入口**（`backend/worlds/routes.ts`，`/api/worlds/*`）：`list` 列世界、`import` 支持直接给 HTML 内容（文件选择 / 拖拽）或本机绝对路径、`read` 取完整 HTML、`rename` 改名、`delete` 连目录删除。
- **打开方式**：不使用左侧世界列表，顶部是**浏览器式标签页**（每个世界一个标签：圆点表示是否已学结构、双击改名、× 删除、`+` 导入 HTML，标签栏下方是工具栏：从路径导入 / 刷新 / 重新载入 / 新窗口 / 全屏 / 结构 / 沉浸）。前端 `read` 到 HTML 后转成 blob URL 塞进 `<iframe>`（不走静态路由，Electron IPC 与浏览器 HTTP 两种通道都可用），并放行 `fullscreen / pointer-lock / autoplay / gamepad` 等权限，游戏类世界可以全屏、锁鼠标、出声；沉浸模式隐藏标签栏与工具栏只留世界（右上角「退出沉浸」）。
- **对话浮窗**：右下角可收起的对话面板（默认展开，状态记在 `localStorage` 的 `moe_world_dialog_open`；收起后变成「对话」气泡）。对话按世界分开保存到会话 `world-<世界 id>`（`~/.moe/sessions/`，切换标签自动载入该世界历史）；每次发送都会把当前世界的标题、大小、源路径和已学结构档案（摘要 / 场景对象 / 着色器 / 地面平面）拼进系统提示，让 AI 围绕这个世界回答或给修改方案；走既有 `/api/chat` 流式链路（`chatStream`，Electron IPC 与 HTTP 都可用），`permission_mode: 'plan'` 只读，遇到 `permission_request` 自动拒绝，失败时显示中文提示（如「连不上模型服务」）；Enter 发送、Shift+Enter 换行，生成中可「停止」。
- **结构学习**（`backend/worlds/structure.ts`，`POST /api/worlds/learn` + `GET /api/worlds/structure`）：静态读世界的 HTML，抽出引擎与维度（three.js / Babylon.js / PixiJS / Phaser / 原生 WebGL / Canvas 2D）、能力清单（WebGL2、GLSL 着色器入口数、实例化渲染、Canvas 程序化贴图、指针锁定、触屏输入、Web Audio、localStorage、实时反射、后期处理、内嵌 data URI）、场景命名对象（`.name = '...'`，滤掉模板前缀与内部名）、自写着色器线索（`customProgramCacheKey` 名 + `SALTLINE_SKY` 这类全大写标记注释）、水平地面平面（`PlaneGeometry(w,h,…).rotateX(-π/2)[.translate(x,y,z)]`）与页面文案，落盘为世界目录下的 `structure.json`（一句话中文摘要 + 各字段），列表项带 `learned` 标记；前端工具栏「结构」按钮打开右侧档案面板（覆盖在舞台上，不挡标签栏），可学习 / 重新学习。
- 桌面上的 `index.html`（Saltline，1.4MB 单文件游戏）已作为第一个世界导入并完成结构学习：`three.js 3D 世界；WebGL2、GLSL 着色器入口 80、实例化渲染；场景命名对象 39 个；自写着色器线索 8 个；主地面 190×320 位于 (-65, 0, 0)`，源路径记在 `meta.json` 的 `source`；「世界模型 · 底座」（`docs/worlds/world-base.html`，240×240 平面 + 东西南北主轴 + 上/中/下三层；拖拽旋转 / 滚轮缩放 / Ctrl+拖拽平移 / 双击复位；底部居中四个角图标亮=显示、暗=收起，状态存 `localStorage` 的 `moe_world_base_corners`；`window.__worldBase()` 暴露 `placeAsset / removeAsset / getAssets / selectAsset / corners` 供后续往底座加素材，点选素材后拖拽定位默认吸附 20 格、Shift 精调、Delete 删除，选中时显示世界坐标；`?demo=1` 放一个示例素材）是第二个世界。

## 3. 快速开始（最小化执行路径）

### 3.1 环境要求

- **Node.js >= 18**（daemon 使用原生 `fetch`、`AbortSignal.timeout`、`crypto.randomUUID`）
- Electron 33（开发依赖，自动安装）

### 3.2 安装

```bash
cd desktop
npm install
```

### 3.3 三种启动路径（按用途选其一）

```bash
cd desktop
# ① 桌面应用（推荐）：named pipe + CBOR，无需手动起后端
npm run dev:electron

# ② 单独起后端（HTTP 模式，供浏览器/前端联调）
npm run start-backend      # 等价于 node start-backend.js

# ③ 仅起前端（需后端已运行，HTTP 模式）
npm run dev
```

### 3.4 打包分发（Windows x64）

```bash
cd desktop
npm install
npm run dist:win        # = npm run build && build-launcher.mjs && scripts/dist-win.mjs
```

产物在 `dist-package/`：

- `MoE-Setup-0.0.1.exe` —— NSIS 安装包（可选安装目录、创建桌面/开始菜单快捷方式）
- `win-unpacked/MoE.exe` —— 免安装版，双击直接运行

> **免安装版启动说明**：真正的 Electron 可执行文件名为 `MoE-Core.exe`，同目录的 `MoE.exe` 是启动包装器（[resources/launcher/MoELauncher.cs](desktop/resources/launcher/MoELauncher.cs)，由 `npm run dist:win` 自动编译）。直接双击 `MoE.exe`：包装器会清空 `ELECTRON_RUN_AS_NODE`、把 `TEMP/TMP/APPDATA/LOCALAPPDATA/userData` 隔离到 `win-unpacked/data`，然后**优先尝试正常沙箱启动**；若核心在 4 秒内以非 0 码退出（本机 Chromium 沙箱初始化失败的典型 `0xC0000005` 立即崩溃），会写 `data/launcher.log` 并自动用 `--no-sandbox` 重试一次（`MOE_FORCE_NO_SANDBOX=1` 可强制跳过首次尝试）。`Start-MoE.cmd` 作为备用启动脚本保留（不再硬编码 `--no-sandbox`）。

> **代码签名**：`npm run dist:win` 默认生成/复用本地开发自签名证书（`~/.moe/certs/moe-dev-signing.pfx`，口令在同目录 `.pass` 文件，公钥证书自动加入当前用户 Root，供本机验证签名），并通过自定义签名钩子 [scripts/electron-sign.cjs](desktop/scripts/electron-sign.cjs)（本机用 PowerShell `Set-AuthenticodeSignature`，规避部分环境 signtool 导入 PFX 失败）自动签 `MoE-Core.exe`、`MoE.exe`、`elevate.exe`、卸载器与 NSIS 安装包；构建结束会打印每个产物的 Authenticode 状态。正式分发请设置标准 electron-builder 环境变量 `CSC_LINK`（pfx 路径或 base64）与 `CSC_KEY_PASSWORD` 使用可信 CA/EV 证书（此时签名钩子回退 signtool）；`MOE_SKIP_DEV_SIGN=1` 可跳过本地签名做未签名构建。注意：自签名证书可让本机 Authenticode 校验通过，但 SmartScreen 仍可能基于云端信誉提示“Windows 已保护你的电脑”（可信 EV 证书或足够下载量才可消除），此时点「更多信息」→「仍要运行」，或用 `Start-MoE.cmd` 启动。

> **自动更新**：集成 `electron-updater`（`src/components/UpdateBanner.tsx` 显示下载进度与「重启并安装」；程序菜单帮助 →「检查更新」可手动触发，手动无更新/失败会短暂提示，自动检查失败仅写日志不打扰）。打包版启动 8 秒后检查一次、之后每 6 小时检查 GitHub Releases；下载完成后右下角提示，点击即 `quitAndInstall()`。`electron-builder.yml` 已配置 `publish: github (literature95/MOE)`，构建会生成 `latest.yml` 与 `resources/app-update.yml`；`latest.yml` 的 sha512/文件大小由 electron-builder 在签名后的安装包上计算（签名钩子先于更新元数据生成）。发布新版本流程：改 `package.json` 版本号 → `npm run dist:win` → 把 `dist-package/MoE-Setup-<ver>.exe`、`latest.yml`、`.blockmap` 上传到 GitHub Releases。

### 3.4.1 本地模型路由 / 故障转移 / 聚合（参考 CC Switch）

> 在设置面板「路由」页启用。网关只监听 `127.0.0.1`，默认端口 `8721`，同时提供 OpenAI Chat Completions 与 Anthropic Messages 兼容端点：
>
> - `GET http://127.0.0.1:8721/v1/models`（按 `anthropic-version` / `x-api-key` 头返回 Anthropic 风格列表，否则 OpenAI 风格）
> - `POST http://127.0.0.1:8721/v1/chat/completions`（OpenAI 协议）
> - `POST http://127.0.0.1:8721/v1/messages`（Anthropic Messages 协议）
> - `GET http://127.0.0.1:8721/health`
>
> OpenAI 客户端：Base URL 设为 `http://127.0.0.1:8721/v1`；Anthropic 客户端（如 Claude Code）：Base URL 设为 `http://127.0.0.1:8721`。API Key 任意填（真实密钥留在本地配置里，由网关转发时注入），模型名使用 `/v1/models` 返回的 id。

- **聚合（Aggregation）**：`aggregate=true` 时，`/v1/models` 把 `config.json` 中已配置的所有模型（`models[]` 每个条目的 `models` 列表）统一暴露为 `<provider>/<model>`（重名时追加 `@<entryId>` 或 `#2`）；按该模型名请求会直接路由到对应条目/提供商。显式路由名称优先级高于聚合模型。**聚合模型本身不做故障转移**（与 CC Switch 一致）。
- **本地路由（Routing）**：显式路由 `{ id, failover, retries, timeoutMs, targets[] }` 对外暴露为模型名 `id`；每个 target 为 `{ entryId, model }`，指向 `config.models` 中某个已配置模型条目。请求按 targets 顺序发出。`failover=false` 只用第一个 target；`failover=true` 失败时按队列切换，`retries` 为全队列失败后的额外重跑轮数，`timeoutMs` 为单次上游「首个事件」超时（流式在首 token 前也可切换）。
- **熔断器（Circuit Breaker）**：每个 target（`entryId::model`）独立计数：连续失败达到 `failureThreshold` → `open`（跳过该 target），等待 `resetTimeoutMs` 后进入 `half_open` 试探，连续成功达到 `successThreshold` → `closed`。失败/跳过/切换事件写入最近 100 条内存事件日志。
- **协议兼容**：网关内部复用 `getLLM`，targets 可以是任意已配置提供商（OpenAI Chat 或 Anthropic Messages 格式），由 MOE 做双向格式转换。对外同时提供 OpenAI `/v1/chat/completions` 与 Anthropic `/v1/messages`（流式与非流式；Anthropic 文本、图片、tool_use/tool_result、工具 schema 会转换到内部消息格式；Gemini 等其它协议暂不支持）。
- **MOE 自用路由模型（先做好自己）**：设置「路由」页点击「设为 MOE 当前模型」会先保存路由配置并确保网关启用，再在 `config.models` 中新增/更新一条「MOE 本地路由」模型条目（id/API key 标记为 `moe-router-local` / `moe-local`，Base URL 指向本地网关 `/v1`，模型列表为当前所有路由名 + 聚合模型名）并设为当前模型。之后 MOE 自己的对话就会经本地网关走故障转移与熔断，不需要任何外部工具。该本地路由条目会被 `configuredEntries()` 与模型目标选择器自动排除，不会进入聚合目录或形成自环。**不接管、不修改其他智能体或 CLI 的配置。**
- **请求统计与日志（本次运行内存态）**：网关记录 `stats`（总请求/成功/失败/Token 总量/byModel）与最近 100 条请求（时间、协议、流式、状态、实际 target、尝试次数、延迟、token、错误），`GET /api/routing` 返回 `stats` + `requests`；设置「路由」页显示统计与最近请求日志。重启 daemon 后清零。
- **管理 API**：`GET /api/routing`（配置 + 网关状态 + 聚合模型目录 + 健康状态 + 事件 + stats/requests）、`PUT /api/routing`（保存并热应用：启动/重启/停止监听）、`POST /api/routing/reset`（清空熔断状态与事件）。配置持久化 `~/.moe/routing.json`（测试可用 `MOE_ROUTING_PATH` 覆盖；模型目标读取 `config.json`，测试可用 `MOE_CONFIG_PATH` 覆盖）。
- **限制**：回环地址无鉴权；流式响应一旦已向客户端发送内容就无法再换 target（只在首字节前故障转移）；不接管其它工具配置；`stop`/`n` 等 OpenAI 参数与 Anthropic `thinking`/`top_k`/`stop_sequences` 未全部透传；Anthropic `count_tokens` 端点暂未实现。

### 3.4.2 六时钟延迟日志与 replay（参考 Freefall）

> `backend/timing.ts`：agent 主循环每一轮（inner loop 迭代）记一条 `ActionTiming`，六段毫秒数追加落本机 `~/.moe/timing/actions.jsonl`（`MOE_TIMING_PATH` 可覆盖，`MAX_LINES=2000` 环形裁剪；`MOE_TIMING_DISABLED=1` 关闭）。只记时间戳与动作标签，不含请求正文/密钥。

| 时钟 | MoE 对应 | 定位什么 |
| --- | --- | --- |
| `observation` | 上轮结果回填 → 本轮请求发出 | steering 注入 / 上下文压缩 / 工具结果预算裁剪耗时 |
| `transport` | 请求发出 → 响应头 | 网络/DNS/代理连接耗时 |
| `inference` | 响应头 → 首 token（TTFT） | 模型首字延迟 |
| `dispatch` | 首 token → 整段生成完成（含 tool_calls 解析）；未收到响应头时兜底从请求发出起算 | 生成速度 / 连接失败卡在哪 |
| `app_response` | 权限决策 + 工具批执行 | 工具与权限开销 |
| `feedback` | 工具结果回填 | 结果装填 |

- **采集**：`TimingCollector` 用单调时钟维护锚点，`getLLM` 的 `onHeaders`/`onFirstToken` 回调在 `_streamOpenAI`/`_streamAnthropic` 的 fetch 响应头与首 token 处打点（OpenAI/Anthropic 两格式通用），`runTurn` 在 ③ 应答、⑤ 工具批、回填各阶段打点。
- **replay**：`npm run timing:replay`（`scripts/replay.mjs`，支持 `--limit/--file/--clear/--json`）打印 Freefall 风格耗时表 + 各阶段 p50/p95/max + 按动作平均总耗时；daemon 侧 `GET /api/timing`、`GET /api/timing/replay`、`POST /api/timing/clear` 供程序查询。

打包布局：`electron-builder.yml` 为唯一配置源；`dist/backend/**` 与其唯一外部依赖 `undici` 解包到 `resources/app.asar.unpacked/`，`skills/` 与 `icon.png` 外置到 `resources/`；主进程以 `app.isPackaged` 区分路径，daemon 经 `MOE_RESOURCES_PATH` 环境变量获知资源根。`scripts/dist-win.mjs` 设置 `ELECTRON_BUILDER_BINARIES_MIRROR` 走 npmmirror，避免 NSIS 工具链直连 GitHub 失败。打包版 DevTools Network 同样不应出现 `127.0.0.1:8720`。

**最小化执行路径**（首次跑通）：

```bash
cd desktop
npm install
npm run dev:electron        # 自动 build:backend + build:electron → spawn daemon → 开窗
# 启动直接进入主界面；模型/角色/记忆/专家在设置面板中配置（启动不再自动弹首次向导）
```

> **启动行为**：`src/App.tsx` 不再自动显示 4 步设置向导（`SetupWizard` 组件保留但未挂载）；启动后端就绪 + 配置 bootstrap 完成后直接进入 `ChatPage`。后端连接/配置拉取期间显示加载态，`ChatPage` 在两端就绪后才挂载（避免技能/历史请求打空）。模型/角色/记忆/专家均在设置面板中配置。

> **模型选中态**：Step 0「已有模型」列表点击某条卡片后，`selectedModelId` 标记当前选中项，卡片背景变蓝（`var(--accent)` #6366f1）、边框同色、文字反白，便于辨识当前正在编辑的模型；未选中项保持默认卡片色（`var(--card-bg)`）。

> **角色/记忆/专家步骤不自动跳转**：向导各步（Step 1 角色、Step 2 记忆、Step 3 专家）点击卡片仅选中（`var(--accent)`），不自动 `setStep` 跳到下一步；用户需手动点底部「下一步 →」推进，便于在同一步内反复对比/切换选项。Step 0 的「添加并继续」按钮仍显式跳转（按钮文案即语义）。

`dev:electron` 流程：`tsc -b backend/tsconfig.json` + `tsc -b electron/tsconfig.json`（Project References，backend 生成 `.d.ts` 供 electron 引用类型，避免把 backend 源码拉进 electron 编译）→ 产物统一输出到 `dist/backend/` + `dist/electron/`（源码目录只有 `.ts`）→ Electron 主进程（`dist/electron/main.js`）用 `ELECTRON_RUN_AS_NODE=1` spawn `dist/backend/daemon.js --pipe <path>` → `ipc-bridge.js` 连接 pipe → 创建窗口。watchdog 在 daemon 崩溃后 1s 自动重启。

> **通道由部署形态决定**：Electron 模式下 preload 注入 `window.electronAPI.api`，`src/api.ts` 的 `isIPCMode()` 返回 `true` 走 pipe；浏览器下为 `false` 走 HTTP。

### 3.5 工作模式（输入文档 → AI 改写输出文档）

- 顶部模式栏切换 `对话 | 工作 | 任务 | 专家 | 记忆 | 权限 | MCP | 上下文 | 路由 | OCR | 模型 | 协作 | 设置`（设置类独立入口位于「模型」左侧，「设置」页聚合这 6 项）；各主 tab 的左侧栏统一默认宽度 `288px`（`LEFT_PANEL_DEFAULT_WIDTH`），最小 `180px`，均可拖拽边缘调节（`useResizablePanel` + 共享 `ResizeHandle`），切换 tab 时不再出现宽度跳变。
- **专家与任务分离**：「专家」是拥有内化知识与能力的角色，回答「谁来做」，对应主 tab「专家」（[ExpertLibraryPage.tsx](desktop/src/pages/ExpertLibraryPage.tsx) 专家页：左侧仅列专家名，右侧严格对应底层三件套内核，只分 `知识底座 / 索引演化 / 门控治理` 三个 tab——`知识底座` 默认展示**专家思维关系图谱**（后端 `backend/experts/mind-graph.ts`，路由 `GET /api/experts/mind-graph?expert_id=&version=`，Canvas 实时力导向、零新增依赖、跟随应用主题）：教材层绿色（`sources/` `notes/` `wiki/` `schema/skills.json`）、记忆层黄色（`memory.md` `projects/` `domains/` `archive/` 与命名空间）、经历层红色（`corrections.md` `heartbeat-state.md` `governance/usage.json` `governance/audit.json`）；关系边表达 `scoped_to / derived_from / inherited / overrides / from_source / affected / reviewed / related` 等；图谱内容按稳定哈希变化时自动在 `governance/snapshots/v<N>.json` 保留一版完整图谱快照（**快照即图谱**，左上版本下拉切换），带纯中文 `搜索...` / `⌘ 命令`（分层统计 / 最近纠正 / 需确认 · 只读 / 导出 JSON）/ 右下缩放条 / 右侧可折叠「图谱设置」（无中英切换），点击节点右上滑入详情卡，可切「目录列表」编辑详情；左侧专家列表头部除「+ 构建」外新增「内化学习」按钮；`索引演化` 展示 ERM KeyStore、检索预演与使用后选择性归因反馈；`门控治理` 展示门控规则、审核锁、`MoE.md` 版本校验、待人工确认队列、修订提案与审计日志。头部不再展示 `expert:xxx` 派发名或「当前对话专家」标签，也不再拆对话专家/任务写作/子代理派发等外围 tab；技能（训练材料）管理与「内化为专家」入口在设置 → 技能页）；「任务」是目标 + 验收，回答「做什么」，对应主 tab「任务」（[ExpertPage.tsx](desktop/src/pages/ExpertPage.tsx)）。
- **self-improving · ERM 查询视图（只读审计图谱）**：在设置面板「技能」Tab 的 self-improving 技能卡（或「记忆」Tab 顶部入口卡）点击「ERM 关系图」，以 Portal 全屏打开 Obsidian 原生图谱风格的只读审计视图。后端 `backend/skills/self-improving-erm.ts`（路由 `GET /api/skills/self-improving/erm?dir=`）只读取 `memory.md` / `corrections.md` / `projects/*.md` / `domains/*.md` / `archive/*.md` / `heartbeat-state.md`，绝不创建或修改文件：默认 `~/self-improving/` 存在记忆文件时走 `live` 实时解析，否则回退 `demo`（与参考 `self.html` 对齐的 35 节点示例投影，顶部标注「示例投影」）；支持指定审计目录 `dir`（非法目录或无记忆文件的目录返回明确错误）。节点按 tier/status 七组着色（confirmed / pattern / pending / warm / cold / namespace / event），关系边将 `inherits` 归一化为 `inherited` 并按 `scoped_to / derived_from / overrides / inherited / from_source / replaced_by` 等类型着色、区分虚线与方向箭头；画布复用主题自适应引擎（`.dark` 黑底浅字 / 浅色白底深字，MutationObserver 实时跟随），带 AABB 防重叠屏幕标签与聚焦边上的关系名药丸标注；左上 `Search...` 支持 `group:` `tier:` `status:` `type:` `scope:` `rel:` `file:` 组合查询，旁侧 `⌘ 命令`（`Ctrl/⌘+K`）含 memory stats / what changed recently / forget X（只读提示需对话确认）/ export memory（导出投影 JSON）；右侧 Graph settings 含 Groups / Entities / Relations 过滤与关系着色、方向箭头开关、Display 与 Forces 滑块，点击节点右上滑入详情面板展示 badges、属性、来源文件与行号及按关系优先级排序的关联节点跳转列表。
- **专家底层同构与图谱快照**：所有专家出生时底层结构一致，差异来自经历沉淀；教材层（绿）为不可变输入，经历层（红）记录纠正/心跳/使用与审计，记忆层（黄）承载 HOT/WARM/COLD 与作用域继承，快照层为前三层自动生成的当前状态（方案 B：`MoE.md` 与 `schema/expert.json.prompt` 是该状态的可读投影，事件驱动刷新并保留版本链）。
  - **同构底层地基（五遍工作法）**：`backend/experts/foundation.ts` 定义每个专家共用的执行地基，幂等写入每位专家 `MoE.md` 首个 H1 之后（接清事项 → 复述确认 → 明确目的 → 预案与授权 → 复盘与建言），并随系统提示常驻注入；领域手册、补充材料与具体工作流均不得削弱或跳过；用户授权一次做完时五遍在内部完成。
  - **内化学习 skill 文件夹**：`POST /api/experts/learn-folder`（`backend/experts/learn-folder.ts`，专家页「内化学习」弹窗支持输入或浏览本地文件夹）把本地 skill 教材目录交给已有专家自行内化：递归收集 `.md/.markdown/.txt`（上限 160 文件 / 200,000 字每篇 / 2,000,000 字总量，跳过 `.git`/`node_modules`/`dist`/`assets` 等），原文按内容哈希幂等写入该专家教材层 `sources/<folderName>/...`（同名同内容复用，同名不同内容另存 `-2` 后缀，绝不覆盖原件），可选调用当前模型生成学习笔记草稿经 `ingestExpertRaw()` 写入记忆层 `notes/`（待人审），并在经历层 `governance/audit.json` 追加 `learn_folder` 审计记录；**绝不改写 `MoE.md` 同构底层地基**，成功后前端刷新思维关系图谱。预览模式传 `preview: true` 只返回文件清单。
  - **一个任务多个专家协作**：`Mission.expertIds`（兼容旧 `expertId`）可绑定多位专家，`buildMissionSystemPrompt()` 拼接所有专家的内化手册并附「多专家协作」分工段落；任务向导与详情支持多选专家、解除绑定（`/api/missions` POST/PATCH 接受 `expert_ids`）。
  - **按需构建专家**：`POST /api/experts/forge` 凭角色名 + 职责描述现场内化专家（有 LLM 用 LLM 蒸馏，否则确定性生成），带 `mission_id` 时自动加入该任务协作列表；任务执行中 agent 可调用 `expert_forge` 工具（`forge`/`list`/`attach`）自己构建或挂载专家；任务向导、任务详情、专家页均提供「+ 构建新专家」入口。
- 左侧选择一份项目输入文档（其中写明编辑要求），输入内容**自动保存但不自动触发 AI**，必须点击「立即运行」才保存并启动 AI；运行期间再次点击会排队并在当前运行结束后用最新输入重跑。选择/更换本地工作区时会自动把工作区划分为 `input/`（输入文件夹）与 `output/`（输出文件夹）并创建 `input/input.md`（已存在不覆盖；新建时内容为空文件，旧版未编辑的占位模板会自动清空；若工作区根目录存在旧版 `input.md` 会自动迁移到 `input/input.md`）并自动设为输入文档；根目录其他旧文件保留原地可读。
- **输入文档标签页**：左侧输入文档区采用与右侧编辑区一致的标签页样式，可同时打开多份输入文档标签；点击标签切换（切换/关闭前会先保存当前输入文档未落盘的改动），点标签上的 ✕ 关闭（关闭当前标签自动切到相邻标签，全部关闭后显示选择输入文档空状态），点「＋」通过系统文件选择器/文件弹窗打开新的输入文档标签；重命名/删除资源管理器中的输入文档时标签列表同步更新。
- 输入文档在桌面端直接从**系统文件选择器**选择（`dialog:openFile`）；所选文件不在当前工作区时自动以其所在目录作为工作区（并初始化 `input/` 与 `output/`）；未选工作区时工作模式页面内也提供「选择工作区文件夹」入口。
- 右侧为编辑文档页面：AI 按输入文档自行判断新建/修改 `output/` 输出文件夹中的输出文档（可多个），改动/新建的文档自动出现在顶部标签页，运行结束停在最后一个改动的文档；用户也可手动编辑（约 800ms 自动保存）；可通过左侧资源管理器点击或右键「在右侧打开」打开工作区其他文档编辑。
- AI 只能使用工作区文件类工具（read_file/grep/glob/list_files/write_file/edit_file），**输入文档只读**；且 `write_file`/`edit_file` 只能写入 `output/` 输出文件夹内的文件，写到 `output/` 之外的位置（包括 `input/`）会被直接拒绝报错，读取仍可访问整个工作区；运行期间不锁编辑、无取消按钮，左侧再次改动会排队并在当前运行结束后用最新输入重跑一次。
- **截图输入**：输入框支持粘贴（Ctrl+V）或拖拽图片；焦点在资源管理器等非输入区域时按 Ctrl+V 粘贴截图也会保存并插入当前输入文档。图片按原始文件名（非法字符/空格转下划线，重名自动追加序号）保存到输入文件夹的 `input/input-assets/` 并在 `input/input.md` 插入 `@file:input/input-assets/xxx.png` 图片引用；插入位置统一以输入框光标竖线为准（光标在末尾则插到末尾，光标在文本中间则插到中间；从未定位过光标时追加到文本末尾）；运行时仅支持视觉的模型会把引用的本地图片（最多 6 张、单张 ≤5MB）作为多模态内容发给模型，非视觉模型会推送 warning 提示截图不会被识别。
- **输入框内联引用胶囊**：输入框内所有 `@file:路径` 引用（图片与普通文件）不再显示为纯文本，而是渲染为截图风格的内联胶囊（`× 文件名`，蓝色文件名），点击 × 移除引用；引用默认与前后文本保持同一行（仅在需要时自动补一个空格，不再强制换行独占一行），胶囊两侧带零宽文本锚点，行首/行尾的引用前后都可正常放置光标并输入文字（保存与复制时自动去除零宽字符）；普通文件胶囊悬停显示 `file:///完整路径` 提示，图片胶囊悬停显示原图小图预览（输入区顶部不再单独显示缩略图条）；底层输入文档仍保存纯文本 `@file:路径`，支持普通文本输入、Enter 换行、纯文本粘贴与图片粘贴/拖拽。
- **工作模式资源管理器与拖拽引用**：工作模式最左侧集成「资源管理器」面板（复用对话模式同一组件，可拖拽调宽、刷新/折叠/关闭，关闭后左侧竖条可重新打开）；文件树中的文件、文件夹与图片可直接拖拽到输入文档输入框插入引用，统一使用 `@file:路径`（文件夹引用发送时在消息末尾附带该文件夹内的文件清单（递归最多 4 层、最多 100 个、跳过隐藏项与 `node_modules/.git/dist/build/.moe` 等），模型再用 read_file / grep 读取其中需要的文件；图片原图在胶囊悬停时显示小图预览并作为截图附带，系统提示要求先用 read_file 读取被引用文件；兼容旧版 Markdown 图片引用 `![alt](路径)`）；也可从系统文件管理器直接拖入当前工作区内的文件/文件夹（经 Electron `webUtils.getPathForFile` 取绝对路径并转为工作区相对路径引用，工作区外会提示只能拖入工作区内文件或文件夹）；插入位置统一以输入框光标竖线为准（光标在末尾则插到末尾，光标在文本中间则插到中间，不按鼠标拖拽落点；从未定位过光标时追加到文本末尾）；也可在资源管理器中勾选文件后点「插入引用」批量插入；点击文件在右侧标签页打开，文本文件可编辑，图片文件（png/jpg/jpeg/gif/webp/bmp/svg/ico，≤5MB）显示图片预览；AI 改动/新建文件后文件树自动刷新。
- **自动全量 / 增量分析**：每个输入文档上次成功运行的输入、摘要、修改文件与模式记录在 `~/.moe/work-runs/<sha1>.json`。首次分析、输入未变化的手动重跑、输入改动较大（变化 >500 字符、或 ≤500 但比例较大且 >60 字符）或新增内容包含「重新分析 / 全部重写 / 从头 / 全量」等指令时走**全量**；同一文档只做少量修改时走**增量**，只把本次 diff、上次摘要与上次修改文件列表发给模型，要求只做最小修改；界面提示区显示本轮为「全量」或「增量（仅处理改动）」及原因。
- **工作区上下文与文档一致性**：运行请求会附带工作区文件清单（递归展示 `input/`、`output/` 等目录并排除隐藏项与 `node_modules/.git/dist/build/.moe` 等），系统提示要求先查看清单、优先读取工作区已有原始资料（HTML 快照/文本/Markdown/图片）并以事实为依据、注明来源文件，禁止编造或用「待核实/示意」替代；同一主题优先用 `edit_file` 更新 `output/` 中已有相关文档、不反复新建近义重复文档；删除/改名/替换结论时必须同步修改 `output/` 中所有相关现有文档；所有新建/修改的文档必须写入 `output/`（强制拦截写到其他目录）。
- 每个文件的每次 AI 覆盖、手动保存与恢复前都会先快照旧内容，历史存于 `~/.moe/work-history/`，最多保留最近 20 版；页面右上角「历史版本」可预览并一键恢复。
- 若配置的工作区目录已被删除/改名/无法访问，文件树与工作模式页面会明确提示「工作区目录不存在或无法访问」并显示原路径，同时提供「重新选择文件夹 / 重新选择工作区文件夹」与「从系统选择输入文档」入口（`/api/workspace/tree` 返回 `{ tree: [], error }`，`fetchFileTree` 抛出错误由界面捕获）。
- 左侧「资源管理器」文件树按编辑器资源管理器样式展示：工作区根目录（工作区文件夹名）为根节点并默认展开，目录带折叠/展开箭头且按需懒加载子目录，文件按扩展名显示彩色类型图标（md/js/ts/json/图片/压缩包等）且不显示文件大小；选中加入上下文的文件在右侧显示圆点（悬停出现空心圆可点击切换），目录含已选文件时名称高亮并显示圆点；顶部「…」菜单提供刷新文件树、全部折叠、更换文件夹、关闭工作区、关闭资源管理器。
- **文件树右键菜单**：在资源管理器文件或目录上右键弹出 VS Code 风格菜单——文件项支持「在右侧打开」「插入到输入文档 / 加入上下文」「查看历史版本（工作模式）」「在文件资源管理器中显示」「用默认程序打开」「在终端中打开」（后三项经桌面端 IPC 执行，浏览器模式自动隐藏）、「复制路径」「复制相对路径」「重命名…」「删除」；重命名/删除为自绘确认弹窗（Esc/点击遮罩取消），重命名/删除成功后自动刷新文件树，并同步更新已打开的标签页、勾选集合、输入文档路径与历史抽屉；后端 `/api/workspace/rename`、`/api/workspace/delete` 拒绝路径越界、名称含分隔符、目标已存在及操作工作区根目录。文件树刷新包含所有已展开的懒加载子目录（`refreshKey` + 内部刷新令牌驱动重新拉取子节点）：删除/重命名文件或目录后旧条目立即从树中消失，AI 运行写入/修改文件时已展开目录也会同步刷新，不再保留旧缓存。

### 3.6 对话模式输入框（与工作模式一致的引用胶囊）

- 对话模式的输入框复用工作模式的 `RichRefInput` 富文本编辑器：`@file:路径` 引用渲染为内联胶囊（`× 文件名`，蓝色文件名），点击 × 移除引用；普通文件胶囊悬停显示 `file:///完整路径` 提示，图片胶囊悬停显示小图预览（输入框中粘贴的图片保存到工作区 `input/input-assets/`，按原始文件名保留、重名追加序号）；
- 底层仍保存纯文本：Enter 发送消息、Shift+Enter 换行（生成中按 Enter 不发送、不改动输入）；粘贴/拖拽图片以 `@file:input/input-assets/xxx.png` 引用插入；支持从资源管理器或系统文件管理器拖入文件/文件夹（文件夹引用 `@file:文件夹路径`，发送时自动注入文件夹内文件清单，支持一次拖入多个条目）；在资源管理器勾选文件「加入上下文」、文件树右键「加入上下文」、编辑器选中文本引用、浏览器/网页结果「加入输入框」等插入动作统一以输入框光标竖线位置为准（焦点不在输入框时用最后一次光标位置，从未定位过光标时追加到末尾），多条文件引用默认保持同一行并在需要时补空格。
- 输入区工具栏：移除联网开关按钮（webview 默认联网开启）与权限模式按钮（权限在设置面板配置）；上下文环（记忆环）位于底部工具栏模型选择器左侧，环内不显示百分比，悬停显示「上下文用量」详细卡片（大号百分比、已使用/上限 token、分段占比条与分类明细）。

### 3.7 模型选择器显示名

- 输入区模型按钮与下拉列表统一显示提供商 `/api/models/list` 返回的官方模型名（如 `deepseek-flash` 显示为 `DeepSeek-V4.1-Flash`），不再只对模型 id 做格式化；选中模型后会后台拉取其所属提供商模型列表解析显示名，拉取失败时退回 `formatModelName(id)` 兜底。
- 输入区模型选择器采用无边框纯文本样式（无背景胶囊与下拉箭头），模型名前显示提供商品牌小图标（内置 DeepSeek/OpenAI/Anthropic/Gemini/Qwen/Kimi/百度等 SVG 图标，其他提供商回退为首字母色块），点击仍可打开模型选择列表。

---

## 4. 环境变量与强制配置项

### 4.1 环境变量

| 变量                         | 作用                                                           | 设置位置                               | 默认                             |
| ---------------------------- | -------------------------------------------------------------- | -------------------------------------- | -------------------------------- |
| `MOE_PORT`                   | standalone HTTP 端口                                           | `start-backend.js` 读取                | `8720`                           |
| `ELECTRON_RUN_AS_NODE`       | 让 Electron 进程以纯 Node 方式运行 daemon 脚本（dev/打包均可） | `electron/main.ts` spawn 时设为 `1`    | 未设置                           |
| `HTTP_PROXY` / `HTTPS_PROXY` | —                                                              | —                                      | **当前未自动读取**（见 §8 避坑） |
| `MOE_MISSIONS_DIR`           | 自治任务定义与事件流目录覆盖（测试隔离）                       | 环境变量                               | `~/.moe/missions`          |
| `MOE_MISSION_TICK_MS`        | 任务调度器扫描间隔（毫秒）                                     | 环境变量                               | `5000`                           |
| `MOE_MISSION_MAX_CONCURRENT` | 调度器并行执行任务上限（并行子 Agent 用）                      | 环境变量                               | `4`                              |
| `MOE_WORKTREES_DIR`          | 子 Agent 并行编排的 git worktree 存放目录                      | 环境变量                               | `~/.moe/worktrees`         |
| `MOE_MISSION_WEBHOOK`        | 任务状态变化通知 webhook（出站 POST JSON）                     | 环境变量（或配置 `missionWebhookUrl`） | 未设置（只写事件流）             |
| `MOE_HTTP_TOKEN`             | HTTP 独立模式鉴权 token（也可用 `--token` 传入）               | 环境变量 / daemon 参数                 | 未设置（不鉴权）                 |
| `MOE_SERVICE_STATE_PATH`     | 后台服务状态文件路径覆盖（测试隔离）                           | 环境变量                               | `~/.moe/server.json`       |
| `MOE_USER_SKILLS_DIR`        | 用户技能目录覆盖（`skill_manage`/`skill_install` 写入位置）    | 环境变量                               | `~/.moe/skills`            |
| `MOE_WORLDS_DIR`             | HTML 世界收藏目录覆盖（测试隔离）                              | 环境变量                               | `~/.moe/html-worlds`             |
| `MOE_WEB_DIST`               | Web 面板构建产物目录覆盖（默认 daemon 旁的 `dist/`）          | 环境变量                               | `desktop/dist`                   |
| `MOE_TELEGRAM_TOKEN`         | Telegram Bot token（或配置 `telegramBotToken`；两者都设才启用网关） | 环境变量 / 配置                       | 未设置                           |
| `MOE_TELEGRAM_CHAT_ID`       | Telegram 允许控制的 chat id（或配置 `telegramChatId`）        | 环境变量 / 配置                       | 未设置                           |

### 4.2 强制配置项（应用内「设置」面板）

| 配置                             | 是否必须 | 说明                                                         |
| -------------------------------- | -------- | ------------------------------------------------------------ |
| `provider` + `api_key` + `model` | **是**   | 发消息/测试连接前必须配置；`base_url` 缺省取 provider 默认值 |
| `workspace`                      | 否       | 文件工作区路径；不选则 `@file:` 注入与文件工具不可用         |
| `activeSkills`                   | 否       | 启用的技能名列表                                             |
| `memoryMode`                     | 否       | `off` / `basic` / `summary`，默认 `off`                      |

> **Nota 生命周期钩子**（`backend/hooks/nota.ts`，三语义）：`user_prompt_submit`（waterfall 可改写用户消息）/ `pre_sampling`（waterfall 可注入请求）/ `tool_pre_execute`（serial 决策链，deny 拦截工具调用，先于权限链）/ `pre_compact`（serial，deny 跳过压缩）/ `post_compact`（emit 通知）/ `subagent_start`/`subagent_end`（emit 通知）。注册表为模块级单例，`registerNotaHook(event, hook)` 注册，错误隔离不打断主循环。

> 模型配置按 `id` 唯一存储在 `models` 数组，`activeModelId` 指向其中一条；发 chat / 测试连接时按 id 派生 `provider/baseUrl/apiKey/model`，单一数据源不冗余同步。

### 4.3 数据目录（持久化，跨 dev/prod 共享）

> 旧版本 `~/.moe-agent/` 会在首次启动时自动迁移到 `~/.moe/`（新目录已存在时不合并，避免覆盖用户数据）；免安装版把整个家目录隔离在 `win-unpacked/data/home/.moe/`。

```
~/.moe/
├── config.json     # 配置（models、activeModelId、workspace、memoryMode 等）
├── roles.json      # 自定义角色
├── permissions.json             # 权限规则（三桶 allow/ask/deny，含 source:manual/auto-deny/plan 分层）
├── sessions/<session_id>.jsonl  # 会话记忆（append-only JSONL 事件流，旧 <id>.json 兼容）
├── plans/<session_id>-<n>.md     # T2.6 plan 磁盘资产（exit_plan_mode 写盘，序号递增，resume 时 loadPlanFile 取最新）
├── missions/<id>.json            # 自治任务定义与运行态（目标/验收合同/计划/预算/判定/交付物）
├── missions/<id>.jsonl           # 自治任务事件流（append-only，崩溃/重启可追溯）
├── html-worlds/<id>/index.html   # HTML 世界正文（单文件 HTML，原样落盘）
├── html-worlds/<id>/meta.json    # HTML 世界元数据（标题 / 字节数 / 来源 / 时间）
├── html-worlds/<id>/structure.json # 世界结构档案（引擎/能力/场景对象/着色器/地面平面，结构学习产物）
├── server.json                   # 后台服务状态（pid / pipe 或 port / token / 构建标签），桌面端据此复用常驻 daemon
├── skills/<name>/SKILL.md        # 用户技能目录（skill_manage / skill_install 创建或安装，与内置 skills/ 合并加载）
├── mcp.json                      # 用户级 MCP 配置（mcp_install 写入 / 手动配置，工作区级为 <ws>/.moe/mcp.json）
├── logs/daemon.log               # 后台 daemon 日志（>5MB 轮转为 daemon.log.1）
├── work-history/<sha1>.json      # 工作模式历史版本快照（每文件保留最近 20 版，含 AI 覆盖/手动保存/恢复前）
└── work-runs/<sha1>.json         # 工作模式运行状态（输入文档上次内容/摘要/修改文件/分析模式，用于自动判断全量或增量）
```

所有 JSON 写入采用**原子写**（临时文件 + `fs.renameSync`），见 [backend/store/io.ts](desktop/backend/store/io.ts)。

---

## 5. API / 函数签名

### 5.1 HTTP 端点（standalone 模式）

daemon 在两种传输层下暴露**同一套路由**（[backend/router.ts](desktop/backend/router.ts) 单一数据源，141 个非流式 + 1 个流式；专家三层路由与 OKF/harness 路由挂在独立模块里，由主路由转接）：

| 方法   | 路径                            | 入参                                                                                                                   | 出参                                                                                                                                   |
| ------ | ------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/api/health`                   | —                                                                                                                      | `{ status: 'ok' }`                                                                                                                     |
| GET    | `/api/models/providers`         | —                                                                                                                      | `{ providers: Record<id, ProviderInfo> }`                                                                                              |
| POST   | `/api/models/list`              | body: `{ provider, base_url, api_key }`                                                                                | `{ ok, models: [{ id, name }], error }`（请求提供商 `/models`）                                                                        |
| GET    | `/api/skills`                   | —                                                                                                                      | `{ skills: Skill[] }`                                                                                                                  |
| GET    | `/api/experts`                  | —                                                                                                                      | `{ experts: ExpertInfo[] }`（内化专家列表，见 §2.4）                                                                                   |
| GET    | `/api/experts/launch`           | query: `expert_id?`                                                                                                    | `{ ok, specs?, catalog?, spec? }`（专家启动规格目录 / 单个专家派发规格）                                                              |
| POST   | `/api/experts/update`           | body: `{ expert_id, name?, description?, prompt?, base_version? }`                                                        | `{ ok, expert }`（人工编辑 `MoE.md` 手册并升版；`base_version` 乐观并发校验，非人工 actor 拒写）                                        |
| GET    | `/api/experts/usage`            | query: `expert_id, limit?`                                                                                             | `{ ok, usage: ExpertUsageEntry[] }`（使用与归因记录，存 `governance/usage.json`）                                                       |
| POST   | `/api/experts/usage`            | body: `{ expert_id, source?, outcome?, input, output, feedback?, retrieved?, session_id?, mission_id? }`              | `{ ok, entry }`（记录使用并按 `retrieved` 真实注入列表做 ERM 选择性归因调权）                                                            |
| POST   | `/api/experts/train`            | body: `{ expert_id, llm?, use_llm?, max_entries?, note? }`                                                             | `{ ok, applied, reason, expert, usedEntries, proposalId? }`（无 LLM 写 `notes/lessons.md` 待审不改手册；LLM 候选转修订提案）               |
| GET    | `/api/experts/knowledge`        | query: `expert_id`                                                                                                     | `{ ok, snapshot }`（四层知识底座快照：layout/core/supplementSkills/manifest/sources/notes/pages/indexMd/logMd/graphJson/schema）                |
| POST   | `/api/experts/skills`           | body: `{ expert_id, skills: string[], import_sources? }`                                                               | `{ ok, skills, sourcePaths?, notePaths?, snapshot, docs, pages }`（人工设置补充技能清单写 `schema/skills.json`；可选把技能原文导入 `sources/` + `notes/` 待审） |
| GET    | `/api/experts/source`           | query: `expert_id, path`                                                                                               | `{ ok, path, text }`（读取 `sources/` 不可变原件内容）                                                                                    |
| POST   | `/api/experts/wiki`             | body: `{ expert_id, path?, slug?, layer: 'notes'|'wiki', kind?, title, body }`                                          | `{ ok, doc, page, docs, pages }`（经写时门控保存 notes/wiki 文档；UI 人工保存清 `review_required`）                                        |
| POST   | `/api/experts/wiki/ingest`      | body: `{ expert_id, name?, content, llm?, use_llm? }`                                                                  | `{ ok, result: { sourcePath, notes, ... }, docs, pages }`（单向流录入：写不可变 `sources/` + `notes/` 待审草稿，不直写 wiki）               |
| POST   | `/api/experts/review`           | body: `{ expert_id, path, read_status? }`                                                                              | `{ ok, doc, docs, pages }`（人工确认评审：`review_required → false`，写入 `human_reviewed_at`）                                             |
| POST   | `/api/experts/wiki/compile`     | body: `{ expert_id, paths? }`                                                                                          | `{ ok, result: { compiled, skippedUnreviewed }, docs, pages }`（只编译已确认笔记到 `wiki/`，跳过未确认笔记）                               |
| POST   | `/api/experts/wiki/update`      | body: `{ expert_id, llm?, use_llm?, note? }`                                                                           | `{ ok, result, docs, pages }`（补齐未笔记化的 sources + 复盘教训写 `notes/lessons.md`）                                                  |
| POST   | `/api/experts/wiki/healthcheck` | body: `{ expert_id, repair? }`                                                                                         | `{ ok, result }`（lint 体检：哈希篡改/缺 frontmatter/证据缺失/断链/KeyStore 漂移等；repair 只安全补登与重建索引，不改已登记 hash）          |
| POST   | `/api/experts/wiki/delete`      | body: `{ expert_id, path }`                                                                                            | `{ ok, deleted, docs, pages }`（仅人工删除文档，并同步清理 ERM KeyStore 实现遗忘传播）                                                     |
| GET    | `/api/experts/governance`       | query: `expert_id`                                                                                                     | `{ ok, reviewLock, integrity, proposals, audit }`（治理层状态）                                                                         |
| POST   | `/api/experts/lock`             | body: `{ expert_id, locked }`                                                                                          | `{ ok, reviewLock }`（切换审核锁，写审计）                                                                                              |
| POST   | `/api/experts/proposals`        | body: `{ expert_id, proposal_id?, action?, title?, source?, candidate?, reason? }`                                     | `{ ok, proposal, expert? }`（创建修订提案 / `accept` / `reject`；采纳经写时门控写入并升版）                                              |
| POST   | `/api/experts/integrity`        | body: `{ expert_id, action?: 'verify'|'repair' }`                                                                      | `{ ok, integrity }`（版本校验 / 同步 hash）                                                                                             |
| GET    | `/api/experts/index`            | query: `expert_id`                                                                                                     | `{ ok, version, updatedAt, entries }`（索引演化层 KeyStore 快照）                                                                       |
| POST   | `/api/experts/index/evolve`     | body: `{ expert_id }`                                                                                                  | `{ ok, result, version, updatedAt, entries }`（渐进演化索引，只动 index.json）                                                          |
| POST   | `/api/experts/index/search`     | body: `{ expert_id, query, limit?, budget_chars? }`                                                                    | `{ ok, hits, chars }`（按索引检索主题页，预算受控）                                                                                     |
| POST   | `/api/experts/compile`          | body: `{ skill_name, llm?, use_llm?, max_chars? }`                                                                     | `{ ok, expert }`（技能 → 内化手册）                                                                                                    |
| POST   | `/api/experts/forge`            | body: `{ name, role, constraints?, llm?, use_llm?, max_chars?, mission_id? }`                                          | `{ ok, expert, mission? }`（按角色现场构建专家；带 mission_id 自动加入任务协作列表）                                                       |
| POST   | `/api/experts/learn-folder`     | body: `{ expert_id, folder, llm?, use_llm?, preview? }`                                                               | `{ ok, result?, preview?, error? }`（内化本地 skill 文件夹为教材，可选生成学习笔记草稿；`preview:true` 仅预览文件清单）                     |
| POST   | `/api/experts/refine`           | body: `{ expert_id, llm, session_id?, notes?, max_chars? }`                                                            | `{ ok, expert }`（对话/反馈 → 新版本）                                                                                                 |
| POST   | `/api/experts/rollback`         | body: `{ expert_id, version }`                                                                                         | `{ ok, expert }`（恢复到历史版本内容）                                                                                                 |
| POST   | `/api/experts/evolve`           | body: `{ expert_id, llm, session_id?, notes? }`                                                                        | `{ ok, applied, reason, expert, currentPassed?, candidatePassed?, total? }`                                                            |
| POST   | `/api/experts/cases`            | body: `{ expert_id, cases: ExpertEvalCase[] }`                                                                         | `{ ok, expert }`（设置评测用例）                                                                                                       |
| DELETE | `/api/experts`                  | query: `id`                                                                                                            | `{ ok }`                                                                                                                               |
| GET    | `/api/models/usage`             | —                                                                                                                      | `UsageInfo`（by_model/by_provider/total_tokens...）                                                                                    |
| GET    | `/api/timing`                   | query: `limit`                                                                                                         | `{ records, stats }`（六时钟延迟日志与 p50/p95 汇总，见 §3.4.2）                                                                       |
| GET    | `/api/timing/replay`            | query: `limit`                                                                                                         | `{ table, stats }`（Freefall 风格 replay 耗时表）                                                                                       |
| POST   | `/api/timing/clear`             | —                                                                                                                      | `{ ok: true }`（清空延迟日志）                                                                                                         |
| GET    | `/api/routing`                  | —                                                                                                                      | `{ config, status, models, health, events }`（本地路由状态，见 §3.4.1）                                                                |
| PUT    | `/api/routing`                  | body: `RoutingConfig`                                                                                                  | `{ ok, config, status, models, health, events }`（保存并热应用）                                                                       |
| POST   | `/api/routing/reset`            | —                                                                                                                      | 清空熔断状态与事件后返回同上快照                                                                                                       |
| GET    | `/api/mcp/status`               | —                                                                                                                      | MCP 服务器连接状态 + 动态工具快照（见 §11.3）                                                                                          |
| GET    | `/api/config`                   | —                                                                                                                      | `ConfigData`                                                                                                                           |
| PUT    | `/api/config`                   | body: `ConfigData`                                                                                                     | `{ ok: true }`                                                                                                                         |
| PATCH  | `/api/config`                   | body: partial `ConfigData`                                                                                             | `{ ok: true, config: ConfigData }`                                                                                                     |
| GET    | `/api/roles`                    | —                                                                                                                      | `{ roles: RoleData[] }`                                                                                                                |
| PUT    | `/api/roles`                    | body: `{ roles: RoleData[] }`                                                                                          | `{ ok: true }`                                                                                                                         |
| GET    | `/api/messages`                 | query: `session_id`                                                                                                    | `{ messages: ChatMessage[] }`                                                                                                          |
| GET    | `/api/sessions`                 | —                                                                                                                      | `{ sessions: SessionInfo[] }`                                                                                                          |
| DELETE | `/api/sessions`                 | body: `{ session_id }`                                                                                                 | `{ ok: true }`                                                                                                                         |
| GET    | `/api/sessions/resume`          | —                                                                                                                      | `{ sessions, last_session_id? }`（崩溃现场）                                                                                           |
| DELETE | `/api/sessions/resume`          | body: `{ session_id }`                                                                                                 | `{ ok: true }`                                                                                                                         |
| POST   | `/api/sessions/import`          | body: `{ session }`                                                                                                    | `{ ok, session_id }`                                                                                                                   |
| GET    | `/api/memory/usage`             | query: `session_id?`                                                                                                   | `{ used_bytes, capacity_bytes, percent, turn_count? }`                                                                                 |
| POST   | `/api/memory/compress`          | body: `{ session_id, provider?, base_url?, api_key?, model? }`                                                         | `{ ok, summary? }`                                                                                                                     |
| POST   | `/api/test`                     | body: `{ provider, base_url, api_key, model }`                                                                         | `{ ok, latency_ms?, model?, error? }`                                                                                                  |
| GET    | `/api/workspace/tree`           | query: `ws_path, show_all?`                                                                                            | `{ tree: TreeNode[], error }`（目录不存在时 `tree: []` 且 `error` 非空）                                                               |
| GET    | `/api/workspace/subtree`        | query: `ws_path, dir_path, show_all?`                                                                                  | `{ tree: TreeNode[] }`                                                                                                                 |
| GET    | `/api/workspace/search`         | query: `ws_path, q, limit?, show_all?`                                                                                 | `{ results: FileSearchResult[] }`                                                                                                      |
| GET    | `/api/workspace/search-content` | query: `ws_path, q, limit?, show_all?`                                                                                 | `{ results: FileSearchResult[] }`                                                                                                      |
| GET    | `/api/workspace/read`           | query: `ws_path, file_path`                                                                                            | `{ content, error }`                                                                                                                   |
| POST   | `/api/workspace/write`          | body: `{ ws_path, file_path, content }`                                                                                | `{ ok, error }`                                                                                                                        |
| POST   | `/api/workspace/rename`         | body: `{ ws_path, file_path, new_name }`                                                                               | `{ ok, path, error }`（仅同目录改名，拒分隔符/重名/根目录）                                                                            |
| POST   | `/api/workspace/delete`         | body: `{ ws_path, file_path }`                                                                                         | `{ ok, error }`（文件或目录递归删除，拒根目录/越界）                                                                                   |
| POST   | `/api/work/init`                | body: `{ ws_path }`                                                                                                    | 创建 `input/` 与 `output/` 并确保 `input/input.md` 存在（迁移旧根目录 `input.md`），返回 `{ ok, inputPath, created, migrated, error }` |
| POST   | `/api/work/run`                 | body: `{ ws_path, input_path, config }`（`config.vision?` 标记模型视觉能力）                                           | SSE 流（工作模式事件，见 5.3）                                                                                                         |
| POST   | `/api/work/asset`               | body: `{ ws_path, data_url, name? }`                                                                                   | 保存输入文档图片到 `input/input-assets/`，返回 `{ ok, path, error }`                                                                   |
| GET    | `/api/work/asset`               | query: `ws_path, file_path`                                                                                            | 读取工作区图片资产（png/jpg/gif/webp/bmp/svg/ico，≤5MB），返回 `{ ok, data_url, error }`                                               |
| POST   | `/api/work/save`                | body: `{ ws_path, file_path, content }`                                                                                | 快照旧内容后写入 `{ ok, error }`                                                                                                       |
| GET    | `/api/work/history`             | query: `ws_path, file_path`                                                                                            | `{ versions: [{ id, time, size, reason }], error }`                                                                                    |
| GET    | `/api/work/history/item`        | query: `ws_path, file_path, id`                                                                                        | `{ content, version, error }`                                                                                                          |
| POST   | `/api/work/history/restore`     | body: `{ ws_path, file_path, id }`                                                                                     | 快照当前后写入旧版 `{ ok, content, error }`                                                                                            |
| GET    | `/api/web/fetch`                | query: `url`                                                                                                           | `{ title, content, blocks, error }`                                                                                                    |
| POST   | `/api/permission`               | body: `{ request_id, permission }`                                                                                     | 响应工具调用权限弹窗（allow/ask/deny）                                                                                                 |
| GET    | `/api/permissions`              | —                                                                                                                      | `{ rules, mode }`（持久化权限规则）                                                                                                    |
| GET    | `/api/missions`                 | —                                                                                                                      | `{ missions: Mission[] }`（自治任务列表，见 §2.5）                                                                                     |
| POST   | `/api/missions`                 | body: `{ objective, title?, expert_id?, acceptance?, schedule?, budget?, permission_tier?, workspace?, llm?, draft? }` | `{ ok, mission }`（默认创建即激活）                                                                                                    |
| POST   | `/api/missions/draft-contract`  | body: `{ objective, workspace?, llm? }`                                                                                | `{ ok, contract, drafted, error }`（目标 → 验收合同）                                                                                  |
| GET    | `/api/inbox`                    | —                                                                                                                      | `{ inbox: [{ mission_id, title, status, escalation }] }`（待回复 escalation）                                                          |
| GET    | `/api/missions/:id`             | —                                                                                                                      | `{ mission, events }`（任务详情 + 最近 300 条事件）                                                                                    |
| PATCH  | `/api/missions/:id`             | body: 字段级补丁（`title/objective/acceptance/schedule/budget/permission_tier/workspace/llm/subgoals/milestones`）                | `{ ok, mission }`                                                                                                                      |
| DELETE | `/api/missions/:id`             | —                                                                                                                      | `{ ok }`（同时删事件流）                                                                                                               |
| GET    | `/api/missions/:id/events`      | query: `limit?`                                                                                                        | `{ events }`                                                                                                                           |
| POST   | `/api/missions/:id/activate`    | —                                                                                                                      | `{ ok, mission }`                                                                                                                      |
| POST   | `/api/missions/:id/pause`       | body: `{ reason? }`                                                                                                    | `{ ok, mission }`                                                                                                                      |
| POST   | `/api/missions/:id/resume`      | —                                                                                                                      | `{ ok, mission }`                                                                                                                      |
| POST   | `/api/missions/:id/respond`     | body: `{ answer }`                                                                                                     | `{ ok, mission }`（回答 escalation，恢复 active 并立即续跑）                                                                           |
| POST   | `/api/missions/:id/run-now`     | —                                                                                                                      | `{ ok, ran, skipped, mission }`（立即执行一轮）                                                                                        |
| POST   | `/api/missions/:id/trigger`     | body: `{ event?, payload?, source? }`                                                                                  | `{ ok, queued, error?, mission }`（外部事件触发：记录事件并排到立即执行，见 §2.5）                                                     |
| GET    | `/api/project/memory`           | query: `workspace`                                                                                                     | `{ notes, truth, stats }`（项目层清单与真相）                                                                                    
| POST   | `/api/project/init`             | body: `{ workspace }`                                                                                                  | 初始化 `<workspace>/.moe/` 保留文件                                                                                           
| POST   | `/api/project/reindex`          | body: `{ workspace }`                                                                                                  | 重建 INDEX.md 锚点                                                                                                         
| POST   | `/api/project/query`            | body: `{ workspace, query, limit? }`                                                                                   | `{ hits }`（BM25 检索）                                                                                                    
| POST   | `/api/project/injection`        | body: `{ workspace, query, budgetChars? }`                                                                             | `{ text, chars }`（注入块预览）                                                                                               
| POST   | `/api/project/duplicate`        | body: `{ workspace, title }`                                                                                           | 查重：exists / probable / unknown                                                                                         
| POST   | `/api/project/note`             | body: `{ workspace, title, content, kind?, tags?, verifiedBy? }`                                                       | 写入待审草稿 / 人工确认条目                                                                                                        
| POST   | `/api/project/approve`          | body: `{ workspace, path, by? }`                                                                                       | 人工确认并按需升格进 TRUTH                                                                                                       
| POST   | `/api/project/deprecate`        | body: `{ workspace, path, reason? }`                                                                                   | 弃用条目                                                                                                                   
| POST   | `/api/project/distill`          | body: `{ missionId }`                                                                                                  | 任务经历蒸馏进项目层待审草稿                                                                                                         
| GET    | `/api/finetune/probe`           | —                                                                                                                      | 环境探测 / 本地模型 / 统计 / 适配器                                                                                                 
| GET    | `/api/finetune/experts`         | query: `expertId?`                                                                                                     | 内化专家清单与 SFT system 提示预览                                                                                                
| GET    | `/api/finetune/novels`          | —                                                                                                                      | 小说库清单与统计                                                                                                               
| POST   | `/api/finetune/novels`          | body: `{ fileName, contentBase64?, filePath?, title?, tags? }`                                                         | 导入 txt（UTF-8/GB18030，sha256 去重）                                                                                        
| PATCH  | `/api/finetune/novels`          | body: `{ id, title?, author?, tags?, notes? }`                                                                         | 更新小说元数据                                                                                                                
| DELETE | `/api/finetune/novels`          | query: `id`                                                                                                            | 删除小说及其 txt                                                                                                             
| GET    | `/api/finetune/novels/content`  | query: `id, offset?, limit?`                                                                                           | 分页读取小说正文                                                                                                               
| POST   | `/api/finetune/novels/search`   | body: `{ query, limit? }`                                                                                              | 按书名 / 正文检索                                                                                                             
| GET    | `/api/finetune/chat-corpus`     | query: `expertId?`                                                                                                     | 真实对话语料统计与专家 system 预览                                                                                                
| POST   | `/api/finetune/chat-corpus`     | body: `{ expertId?, name?, minAssistantChars?, maxPairs? }`                                                            | 从真实对话生成 LLaMA-Factory SFT messages 数据集                                                                                 
| GET    | `/api/finetune/deai/probe`      | —                                                                                                                      | 去 AI 味 LoRA 状态、下载地址与启动命令                                                                                             
| POST   | `/api/finetune/deai/preview`    | body: `{ text, targetChars?, maxChars? }`                                                                              | Clean-Chunk 切块预览                                                                                                         
| POST   | `/api/finetune/deai/rewrite`    | body: `{ text, baseUrl?, backend?, ... }`                                                                              | 本地 DeAI LoRA 逐块去 AI 味（LoRA 缺失时返回占位提示）                                                                               
| POST   | `/api/finetune/corpus`          | body: `{ novelIds?, mode?, chunkChars? }`                                                                              | 生成 CPT / SFT 训练语料                                                                                                      
| GET    | `/api/finetune/script`          | —                                                                                                                      | 查看 QLoRA 训练脚本                                                                                                          
| GET    | `/api/finetune/jobs`            | —                                                                                                                      | 训练任务与适配器清单                                                                                                             
| POST   | `/api/finetune/jobs`            | body: `{ corpusPath, baseModel, outputName, ... }`                                                                     | 启动 QLoRA 微调（单任务串行）                                                                                                     
| GET    | `/api/finetune/jobs/log`        | query: `id, tail?`                                                                                                     | 查看训练日志                                                                                                                 
| POST   | `/api/finetune/jobs/cancel`     | body: `{ id }`                                                                                                         | 停止运行中的训练                                                                                                               
| GET    | `/api/finetune/adapters`        | —                                                                                                                      | LoRA 适配器与加载命令                                                                                                          
| GET    | `/api/finetune/novel/state`     | query: `projectId?, modelKey?`                                                                                         | 整章训练面板快照：项目、模型、三档预设、显存门槛、已切样本、命题进度、运行记录（见 §2.6.1）                                     
| POST   | `/api/finetune/novel/projects`  | body: `{ name?, novelIds? }`                                                                                           | 新建项目（一本目标长篇或同一作者的几本）                                                                                            
| PATCH  | `/api/finetune/novel/projects`  | body: `{ id, name?, novelIds? }`                                                                                       | 修改项目                                                                                                                 
| DELETE | `/api/finetune/novel/projects`  | query: `id`                                                                                                            | 删除项目及其样本、命题与运行记录                                                                                                     
| POST   | `/api/finetune/novel/prepare`   | body: `{ projectId?, passageMax?, passageMin?, contextChars? }`                                                        | 清洗原文 + 整章切窗 + 产出 sft/cpt/passages/stats                                                                             
| POST   | `/api/finetune/novel/premise`   | body: `{ projectId?, baseUrl?, apiKey?, model?, maxPassages? }`                                                        | 后台启动命题反推（OpenAI 兼容端点）                                                                                                
| POST   | `/api/finetune/novel/premise/cancel` | body: `{ projectId? }`                                                                                            | 停止命题反推                                                                                                               
| GET    | `/api/finetune/novel/jobs`      | —                                                                                                                      | 整章训练运行清单                                                                                                             
| POST   | `/api/finetune/novel/jobs`      | body: `{ projectId?, mode?, preset?, modelKey?, runName?, force? }`                                                    | 启动整章 bf16 LoRA 训练（显存不足拒绝，除非显式 force）                                                                            
| GET    | `/api/finetune/novel/jobs/log`  | query: `id, tail?`                                                                                                     | 训练日志与 run_status 阶段进度                                                                                                   
| POST   | `/api/finetune/novel/jobs/cancel` | body: `{ id }`                                                                                                       | 停止运行中的整章训练                                                                                                          
| GET    | `/api/worlds/list`              | —                                                                                                                      | `{ worlds, dir }`（HTML 世界清单与收藏目录，见 §2.7）                                                                             
| POST   | `/api/worlds/import`            | body: `{ html?, path?, title?, source? }`                                                                              | 导入单文件 HTML 为一个世界（内容或本机绝对路径）                                                                                    
| GET    | `/api/worlds/read`              | query: `id`                                                                                                            | `{ world, html }`（取完整 HTML 供 iframe 打开）                                                                                 
| POST   | `/api/worlds/rename`            | body: `{ id, title }`                                                                                                  | 重命名世界                                                                                                                     
| POST   | `/api/worlds/delete`            | body: `{ id }`                                                                                                         | 删除世界（连目录一起删）                                                                                                             
| POST   | `/api/worlds/learn`             | body: `{ id }`                                                                                                         | 学习世界结构：静态分析 HTML 并写 `structure.json`（见 §2.7）                                                                        
| GET    | `/api/worlds/structure`         | query: `id`                                                                                                            | `{ structure }`（已学的世界结构档案，未学习为 `null`）                                                                               
| GET    | `/api/harness/profiles`         | —                                                                                                                      | `{ profiles: HarnessProfile[] }`（harness profile 清单：提示片段 / 工具白名单 / 检查器 / 记忆策略）                                         
| POST   | `/api/harness/select`           | body: `{ objective, profile?, extra? }`                                                                                | `{ profile }`（按目标选 harness，显式 profile 优先）                                                                              
| GET    | `/api/harness/usage`            | query: `limit?`                                                                                                        | `{ records, summary, text }`（每轮复盘记录与按 profile 汇总）                                                                      
| POST   | `/api/webhook`                  | body: `{ mission_id, event?, payload?, source? }`                                                                      | `{ ok, queued, error?, mission }`（通用入站 webhook，按 mission_id 触发；任务不存在 404）                                              |
| POST   | `/api/chat`                     | body: `{ message, session_id, config }`                                                                                | SSE 流（见 5.3）                                                                                                                       |
| POST   | `/api/steer`                    | body: `{ session_id, text }`                                                                                           | P2-1 流式插话：向正在流式生成的会话注入用户消息（采样中打断）                                                                          |
| POST   | `/api/sessions/fork`            | body: `{ session_id }`                                                                                                 | P2-2 树形 fork：克隆父会话为新分支（meta 记录 parentId）                                                                               |

> IPC 模式下：非流式走 `call` → `response`；`/api/chat` 走 `stream:start` + `event`+ + `stream:end`；插话走 `stream:steer`。
>
> HTTP 鉴权：设置 `MOE_HTTP_TOKEN` / `--token` 后，除 `GET /api/health` 与 `OPTIONS` 预检外，请求须携带 `x-moe-token` 头或 `Authorization: Bearer <token>`，否则返回 401（详见 §2.5）。

> `/api/memory/usage` 兜底逻辑：`session_id` 为空或会话文件不存在（新会话/过期 sessionId）时返回**全局用量**（汇总 `sessions/` 下所有文件，`capacity = 会话数 × 1MB`）。`MemoryTab`(div 进度条) 调用 `fetchMemoryUsage(config.sessionId)` 显示记忆容量用量；`MemoryRing`（输入区上下文环）改用前端 `analyzeContext(messages)` 统计当前会话上下文 token 估算值并与 `contextWindow`（默认 128K）对比，环内不显示百分比文字，悬停展开「上下文用量」明细（百分比、已用/上限 token、分段占比条与用户输入/助手回复/工具调用/工具结果分类）。

### 5.2 关键 TypeScript 签名

```ts
// backend/chat.ts —— 流式聊天核心
interface ChatConfig {
  provider?: string;
  base_url?: string;
  api_key?: string;
  model?: string;
  temperature?: number;
  workspace?: string;
  active_skills?: string[];
  expert_id?: string; // 单一内化专家 id；设置后忽略 active_skills/triggers 且不暴露 skill_* 工具
  system_prompt?: string;
  memory_mode?: string; // 'off' | 'basic' | 'summary'
  memory_turns?: number;
}

type ChatEvent =
  | { type: "session"; session_id: string }
  | { type: "token"; content: string }
  | { type: "tool_start"; name: string; args: Record<string, unknown> }
  | { type: "tool_end"; name: string; result: string; ok: boolean }
  | { type: "choices"; choices: unknown[] }
  | { type: "done" }
  | { type: "error"; message: string };

function streamChat(
  message: string,
  session_id: string,
  config: ChatConfig,
): AsyncGenerator<ChatEvent>;

// backend/models/llm.ts —— LLM 工厂
function getLLM(config: LLMConfig): LLM;
// LLM.astream(messages, tools?) => AsyncGenerator<{type:'token',content} | {type:'complete',content,tool_calls}>
function configureDispatcher(config?: {
  proxy?;
  connectTimeout?;
  headersTimeout?;
}): void;
```

### 5.3 流式事件（前端 `ChatStreamEvent`）

前端 [src/api.ts](desktop/src/api.ts) 把后端 `ChatEvent` 透传为判别式联合，消费端按 `event.type` 收窄：

| `type`       | 字段           | 含义                              |
| ------------ | -------------- | --------------------------------- |
| `session`    | `session_id`   | 会话 id（首次发消息懒生成，UUID） |
| `token`      | `content`      | 流式 token 增量                   |
| `tool_start` | `name`, `args` | 工具调用开始                      |
| `tool_end`   | `result`, `ok` | 工具调用结束                      |
| `choices`    | `choices`      | 模型返回的可选分支                |
| `error`      | `message`      | 错误（流不中断，继续可收）        |
| `done`       | —              | 流结束                            |

工作模式流（`src/api.ts` 的 `WorkStreamEvent`，HTTP `/api/work/run` SSE 或 IPC `stream:start` 且 body 带 `work: true`）：

| `type`          | 字段                 | 含义                                                 |
| --------------- | -------------------- | ---------------------------------------------------- |
| `status`        | `message`            | 运行阶段提示                                         |
| `analysis_mode` | `mode`, `reason`     | 本轮自动判定的分析模式（`full`/`incremental`）与原因 |
| `warning`       | `message`            | 非视觉模型遇到截图/部分图片未附带等提醒              |
| `tool_start`    | `name`, `args`       | 白名单工具调用开始                                   |
| `tool_end`      | `name`, `ok`         | 工具调用结束（含被拒绝的写入）                       |
| `file_changed`  | `path`, `created`    | AI 写入/新建文件（旧内容已先入历史）                 |
| `done`          | `changed`, `summary` | 完成，携带改动文件列表与总结                         |
| `error`         | `message`            | 运行失败                                             |

> **实时流式**：后端 `streamChat`/`runTurn` 逐 token 直通（`forward`/`drain` 实时转发，不再 `collect` 缓冲整轮响应），HTTP SSE 首帧 `flushHeaders()+setNoDelay(true)`；前端按 `requestAnimationFrame` 批量合并 token 刷新、`MessageBubble`/侧边面板 `memo` 隔离重渲染，仅贴底时自动滚动（用户上翻查看历史不打断）。

---

## 6. 行为限制与失败模式

### 6.1 重试与超时

| 场景                      | 策略                   | 值                                                |
| ------------------------- | ---------------------- | ------------------------------------------------- |
| 前端 HTTP 非流式请求      | `fetchWithRetry` 重试  | 默认 2 次，退避 `1s × (i+1)`；`AbortError` 不重试 |
| 前端 `/api/chat` 流式     | 不重试                 | `retries=0`（避免重复消费 SSE）                   |
| IPC 非流式 `call`         | 请求超时               | 30s（`REQUEST_TIMEOUT_MS`）                       |
| IPC 连接失败              | 指数退避重连           | 1s → 2s → 4s → ... 上限 15s                       |
| daemon 崩溃               | watchdog 重启          | exit 后 1s 重新 spawn                             |
| LLM HTTP                  | undici 全局 Dispatcher | `connectTimeout` 30s，`headersTimeout` 60s        |
| 网页抓取 `/api/web/fetch` | `AbortSignal.timeout`  | 20s                                               |

### 6.2 并发与写入

- **配置写入**：`setConfig` 累积脏字段，防抖 600ms 批量 `PATCH /api/config`，避免高频写打满请求
- **PATCH 字段级合并**（[backend/store/config.ts](desktop/backend/store/config.ts)）：标量覆盖、`models` 按 `id` upsert（编辑单个模型不冲掉其他模型）、其余数组整表替换，避免并发覆盖丢字段
- **页面隐藏/关闭**：强制 flush 防抖队列，`keepalive` 保证卸载时请求仍能发出
- **磁盘写入**：config / roles / sessions 全部原子写（临时文件 + `fs.renameSync`），共享 [backend/store/io.ts](desktop/backend/store/io.ts)

### 6.3 安全与隐私

- **路径越界保护**：`workspace/read`、`workspace/write`、`workspace/subtree`、`workspace/rename`、`workspace/delete` 一律校验 `path.resolve` 结果必须以 `base + path.sep` 开头，防 `../` 逃逸；重命名/删除拒绝工作区根目录
- **文件读取限制**：单文件 1MB（`MAX_READ_BYTES`），前 8KB 含 `\0` 判定为二进制拒绝文本展示
- **`shell:openExternal`**：仅允许 `http(s)://`，阻止 `file://` 等协议
- **桌面端文件操作 IPC**：`shell:revealInFolder`、`shell:openPath`、`shell:openTerminal` 均先经 `resolveWorkspaceTarget` 校验目标位于当前工作区内，越界直接拒绝
- **数据流**：所有数据本地存储；API key 明文存于 `~/.moe/config.json`；**仅与用户配置的 LLM 提供商通信**，无任何遥测/上报
- **CORS**：HTTP 传输层对 loopback 开放必要头，仅本机访问

### 6.4 威胁模型（必读）

> MoE 是**单机个人工具**，安全设计以"本机用户可信"为前提，不是面向公网/多租户的服务。下列风险边界需使用者知晓：

| 风险面                         | 现状                                                                 | 说明                                                                                                                                                                 |
| ------------------------------ | -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **HTTP 端口无鉴权**            | daemon 监听 `127.0.0.1:8720`，无 token 校验                          | 本机任意进程/网页均可调 `/api/chat` 驱动其执行 bash/写文件。浏览器场景务必保持 loopback 绑定；公网部署前须自加鉴权反代                                               |
| **bypass 权限模式**            | `permissionMode='bypass'` 时所有工具放行（含硬规则危险命令除外）     | 等同于将 shell 完全交给 LLM，仅在隔离环境/可信任务时启用；配合 HTTP 无鉴权时是**远程命令执行通道**                                                                   |
| **prompt 注入 → 本地文件外泄** | `@file:` 引用、`web_fetch` 结果可被模型读入上下文                    | 已对 `@file:` 做工作区 containment 校验（`compaction.collectFileAttachments`）、sessionId 路径穿越净化（`store/io.sanitizeSessionId`）；但仍建议敏感目录单独开工作区 |
| **API key 明文存储**           | `~/.moe/config.json`                                           | 依赖本机文件权限保护，不进 git；多用户机器自行 `chmod 600`                                                                                                           |
| **危险命令权限**               | `rm`/`del`/`format`/`git reset --hard` 等硬规则任何模式弹窗（§10.1） | 弹窗 60s 超时 → `default` 模式回退 `deny` 安全默认                                                                                                                   |

**使用守则**：①浏览器/standalone 模式下不要用 `bypass`；②工作区根目录不要设为 `$HOME` 或系统盘根；③不要把 daemon 暴露到公网。详见 [TURN-BASED-LOOP.md §10](TURN-BASED-LOOP.md) 权限子系统。

### 6.5 供应链纪律与提交校验（pre-commit hook）

- **供应链硬化**（对齐 Pi 工程纪律）：直接依赖全部精确锁定（`.npmrc` `save-exact=true`，无 `^`/`~`）；`package-lock.json` 是依赖事实基准；`.npmrc` 另设 `min-release-age=2` 拒绝解析"同日发布"的依赖（npm 11 会提示 Unknown config 属正常，行为仍生效）
- **lockfile 闸门**：暂存 `package-lock.json` 提交时若无 `MOE_ALLOW_LOCKFILE_CHANGE=1` 环境变量则直接拒绝，依赖变更必须有意识提交
- **hooks 换行**：`.gitattributes` 强制钩子脚本 LF（`eol=lf`），防止 Windows 检出 CRLF 破坏 `/bin/sh`
- 仓库已配置版本化 pre-commit 钩子（`desktop/scripts/hooks/pre-commit`），提交前自动执行 `check:lockfile` + `check:providers`（seed 与生成产物一致性）+ `build:backend` + 全量测试套件（`test.js` 1125 断言 + `verify-tools.js` 381 断言，共 1506）+ `check-baselines`（棘轮基线：最大文件行数/超 800 行文件数/any 数/missions 模块 process.env 直读次数只许下降，P2 工程质量）+ `check-readme-numbers`（文档断言数门禁，P1-5）
- 启用方式（克隆后、仓库根目录执行一次）：`git config core.hooksPath desktop/scripts/hooks`
- 目的：杜绝修订记录"全绿"声明与实际测试结果脱节（历史教训见 TURN-BASED-LOOP.md §20 "修复"行）

---

## 7. 输入输出示例

### 7.1 健康检查（正常）

```bash
curl http://127.0.0.1:8720/api/health
# => {"status":"ok"}
```

### 7.2 测试连通性（正常 / 异常）

```bash
# 正常
curl -X POST http://127.0.0.1:8720/api/test \
  -H 'Content-Type: application/json' \
  -d '{"provider":"openai","api_key":"sk-...","model":"gpt-4o"}'
# => {"ok":true,"latency_ms":842,"model":"gpt-4o"}

# 异常（key 无效）
curl -X POST http://127.0.0.1:8720/api/test \
  -H 'Content-Type: application/json' \
  -d '{"provider":"openai","api_key":"bad","model":"gpt-4o"}'
# => {"ok":false,"error":"OpenAI API 401: {\"error\":{...}}"}
```

### 7.3 流式聊天（SSE 正常）

```bash
curl -N -X POST http://127.0.0.1:8720/api/chat \
  -H 'Content-Type: application/json' \
  -d '{"message":"hi","session_id":"","config":{"provider":"openai","api_key":"sk-...","model":"gpt-4o"}}'
# data: {"type":"session","session_id":"828ddfed-1115-43e0-a051-24c00052d5a5"}
# data: {"type":"token","content":"Hello"}
# data: {"type":"token","content":"!"}
# data: {"type":"done"}
```

### 7.4 流式聊天（异常：无 api_key）

```bash
curl -N -X POST http://127.0.0.1:8720/api/chat \
  -H 'Content-Type: application/json' \
  -d '{"message":"hi","session_id":"","config":{"provider":"openai","api_key":"","model":"gpt-4o"}}'
# data: {"type":"session","session_id":"08b7eeaf-..."}
# data: {"type":"error","message":"OpenAI API 401: ..."}
# data: {"type":"done"}
```

> 错误事件不中断流，前端可继续接收后续事件；`session` 事件一定先发（保证 session_id 落盘，避免孤儿会话）。

### 7.5 配置 PATCH（字段级合并）

```bash
# 只更新 activeModelId，不影响 models 数组里其他条目
curl -X PATCH http://127.0.0.1:8720/api/config \
  -H 'Content-Type: application/json' \
  -d '{"activeModelId":"m1"}'
# => {"ok":true,"config":{"activeModelId":"m1","models":[...], ...}}
```

### 7.6 路径越界（拒绝）

```bash
curl 'http://127.0.0.1:8720/api/workspace/read?ws_path=/proj&file_path=../../etc/passwd'
# => {"content":"","error":"access denied"}
```

---

## 8. 已知问题与避坑指南

1. **代理已支持环境变量透传**：`daemon.ts` 启动时读取 `HTTPS_PROXY`（优先）/ `HTTP_PROXY`（含小写变体）传给 undici 全局 Dispatcher，无需改代码即可走代理。注意 undici `Agent.proxy` 仅接受单一 URL，同时设置时按上述优先级取一个；`NO_PROXY` 暂不支持（计划项）。
2. **API key 明文存储**：`~/.moe/config.json` 不加密，多用户/共享机器注意权限。
3. **backend IDE 报模块解析错误**：后端 tsconfig 必须是 `backend/tsconfig.json`（默认名 + 最近位置），否则 IDE 用根 `tsconfig.json`（前端）归属 backend 文件会误报 `./store/memory` 找不到。改完后 `Ctrl+Shift+P → TypeScript: Restart TS Server`。
4. **编译产物 gitignore**：`dist/` 为 `tsc -b`（Project References）+ `vite build` 统一输出目录，含 backend/electron 的 `.js` + `.d.ts` + `.tsbuildinfo` + 前端产物，已 gitignore；源码目录（`backend/`、`electron/`）只有 `.ts`。改 `.ts` 后需 `npm run build:backend` / `npm run build:electron`（`dev:electron` 与 `build` 已自动编译两者）。
5. **daemon 端口冲突**：standalone 模式 8720 被占时，用 `MOE_PORT=8721 node start-backend.js`。
6. **Electron 模式不见 HTTP 请求是正常的**：Electron 模式走 named pipe，DevTools Network 面板**不应**出现 `127.0.0.1:8720`；若出现说明 `isIPCMode()` 失败（preload 未注入 `electronAPI.api`），检查 preload 路径与 contextIsolation。
7. **Anthropic 格式 tool 转换**：`_streamAnthropic` 自动把 OpenAI 的 `tool`/`tool_calls` 互转；`max_tokens` 默认 8192，可在 `config.max_tokens` 覆盖（`/api/chat` 的 config 或 `~/.moe/config.json` 均可），长输出场景按需调大。
8. **流式请求不重试**：`/api/chat` 网络抖动失败不会自动重试（避免重复消费/重复扣费），由前端 UI 提示用户重发。
9. **skills 目录路径漂移（Scheme B 遗留）**：`/api/skills` 与 `streamChat` 读取技能目录时，**不能**用 `path.join(__dirname, '..', 'skills')`——Scheme B 后编译产物在 `dist/backend/`，该路径会解析到不存在的 `dist/skills`，导致前端显示「暂无能力」。必须用 [backend/paths.ts](desktop/backend/paths.ts) 的 `getSkillsDir()`：向上查找 `package.json` 定位项目根再拼 `skills/`，与编译输出深度解耦。`router.ts` 与 `chat.ts` 共用此函数。
10. **API 响应禁用缓存**：`http.ts` 的 `json()` 统一设 `Cache-Control: no-store`。动态数据（config/skills/models/roles/messages）绝不缓存，否则修复后端后浏览器仍命中旧空响应（如 `/api/skills` 旧的 `{"skills":[]}`），前端恒显「暂无能力」。改后端需重启 daemon + 浏览器硬刷新（Ctrl+Shift+R）清旧缓存。

---

## 9. 文件树结构（desktop/ 核心文件说明）

> **仓库根目录约定（2026-12-19 起）**：只保留 `desktop/`（完整应用工程）、`docs/`（[plan.md](docs/plan.md) + `superpowers/` 设计/实施文档 + `worlds/` 世界模型底座：`world-base.template.html` 模板、`build-world-base.mjs` 内嵌 three.js 的构建脚本、`world-base.html` 产出的单文件世界）、`README.md` 与隐藏的 `.git/`、`.gitignore`、`.gitattributes`。下面是 `desktop/` 内的结构（相对 `desktop/`）；`dist/`、`dist-package/`、`node_modules/`、`logs/`、`.tmp-run/`、`.tmp-build/` 都被 `.gitignore` 忽略。

```text
desktop/
├── electron/               # Electron 主进程与 preload（TypeScript 源码，tsc -b 编译到 dist/electron/）
│   ├── tsconfig.json       # electron TS 编译配置（include electron/**/*.ts，lib ES2022+DOM）
│   ├── main.ts             # 主进程入口：确保后台 daemon（复用/常驻）+ --hidden 模式 + 自启/服务 IPC + 窗口管理 + electron-updater 自动更新
│   ├── daemon-service.ts   # 后台服务生命周期：server.json 探测/复用/替换、detached 启动、看门狗、日志轮转、停止
│   ├── auto-start.ts       # 开机自启：Windows Run 注册表 / macOS LaunchAgent / Linux autostart（登录后 --hidden 拉起后台服务）
│   ├── ipc-bridge.ts       # named pipe 客户端：帧解析 + 请求/流关联 + 指数退避重连
│   ├── preload.ts          # 注入 window.electronAPI（api 命名空间 + webview + updater）
│   ├── webview-inject.ts   # 网页视图工具栏注入脚本（@ts-nocheck，纯字符串生成器）
│   └── webview-preload.ts  # 网页视图 preload（选择器/元素拾取）
├── electron-builder.yml    # 打包配置唯一来源（asar + asarUnpack/extraResources + NSIS/dir）
├── src/                    # React 前端
│   ├── App.tsx             # 根组件（dark/健康轮询/bootstrap/flush + 后端就绪门控 + 首次引导按需弹出 + ChatPage）
│   ├── api.ts              # API 客户端：isIPCMode 检测，IPC/HTTP 双通道统一 request<T>
│   ├── constants.ts        # 缩放/面板宽度集中常量（浏览器模式兜底值）
│   ├── electron.d.ts       # window.electronAPI 全局类型声明（含 window/menu/api/webview/constants）
│   ├── store.ts            # Zustand 状态管理（AppState 已导出供 hook 复用）
│   ├── roles.ts            # 内置角色定义
│   ├── utils/              # contextAnalysis（上下文分析）+ modelConfig（同密钥模型组合并）+ modelName（模型显示名格式化）
│   ├── hooks/              # useResizablePanel（三处面板拖拽去重）+ useChatStream（流式收发/权限/恢复）
│   ├── pages/              # ChatPage：模式切换（对话/工作/任务/专家/模型/协作）+ 对话编排（流式逻辑在 useChatStream）；WorkModePage：工作模式（资源管理器拖拽引用 + 输入文档自动保存/点击立即运行 + 截图粘贴/拖拽/插入 + 多标签编辑页 + 排队运行 + 全量/增量提示）；ExpertPage：任务页（任务列表 + 待回复收件箱 + 详情/验收 gate 输出/时间线 + 多专家协作与按需构建 + 新建向导 + AI 补全验收标准）；ExpertLibraryPage：专家页（左侧仅专家名；右侧 知识底座 / 索引演化 / 门控治理 三 tab，对应 llm-wiki 四层底座 + ERM KeyStore/选择性归因 + Quipu 写时门控三件套内核）；ModelPage：模型中心（模型列表 / 本机部署 / 本地运行时 / OCR / 选型指南五个分区）；CollabPage：仿 Orca 多 Agent 协作工作台（并排面板/活动流/回复）；HtmlWorldPage：html 世界（浏览器式顶部标签页 + iframe 直接打开 + 按世界保存的对话浮窗，见 §2.7）
│   └── components/
│       ├── WorldDialog.tsx     # html世界右下对话浮窗：按世界分开保存、注入结构档案、plan 只读权限 + 自动拒绝写工具
│       ├── WorldStructurePanel.tsx # html世界右侧结构档案面板（能力/场景对象/着色器/地面/文案）
│       ├── setup/          # SetupWizard（4 步设置向导组件，保留但启动不再自动弹出）
│       ├── chat/           # InputArea / MessageBubble / MemoryRing / WebPreview / PermissionDialog / SessionRestore
│       ├── work/           # 工作模式：FilePickerModal（工作区文件选择弹窗）+ HistoryDrawer（历史版本预览/恢复侧栏）
│       ├── workspace/      # EnvironmentPanel（文件树 + 网页工作区，左栏）+ BrowserPanel（内置 WebContentsView，iframe + 文本兜底 + web_fetch 联动）
│       ├── models/         # ModelGuide（本地运行时预设 Ollama/llama.cpp/vLLM/LM Studio + 一键添加模型；Xiaomi-OCR-0 量化推荐；BGE-M3 选型与启动命令）
│       ├── settings/       # SettingsPanel（模型/角色/记忆/权限/专家/MCP/上下文/路由/OCR Tab，停靠式右栏）
│       ├── FileTree.tsx    # 资源管理器风格文件树（根节点/箭头懒加载/彩色类型图标/右侧选中圆点/文件行可拖拽引用/右键菜单重命名、删除、复制路径等）
│       └── FileEditor.tsx
├── backend/                # Node.js 后端（全部 TypeScript，tsc in-place 编译）
│   ├── tsconfig.json       # 后端 TS 编译配置（include backend/**/*.ts，含 vendor/cbor/）
│   ├── daemon.ts           # 统一入口：--pipe / --port / --token / --tag / --host；启动任务调度器与消息网关；写/清 server.json
│   ├── service-state.ts    # 后台服务状态文件（~/.moe/server.json）读写 + pid 存活判断
│   ├── timing.ts           # 六时钟延迟日志（~/.moe/timing/actions.jsonl）+ TimingCollector + replay 汇总（§3.4.2）
│   ├── web-static.ts       # M4：daemon 托管 Vite 构建产物（SPA fallback / assets 长缓存 / 路径穿越防护）
│   ├── gateway/            # M4 消息网关：webhook 出站（企微/钉钉/飞书/ntfy）+ Telegram 双向命令
│   │   ├── types.ts        # GatewayMessage / InboundMessage / MessageGateway 接口
│   │   ├── webhook.ts      # URL 平台识别 + payload 适配 + 多目标广播
│   │   └── telegram.ts     # Bot API 长轮询入站 + 命令解析（复用 router.dispatch）+ 出站发送
│   ├── protocol.ts         # 协议 v2 帧编解码 + CBOR + 消息工厂
│   ├── router.ts           # 共享 dispatcher（非流式路由，pipe/http 共用；含 /api/work/* 历史、保存与图片资产）
│   ├── chat.ts             # streamChat 流式核心（上下文解析 + 工具调用 + 记忆 + cron executor 装配）
│   ├── work.ts             # 工作模式流式核心（独立工具循环，文件类工具白名单，写前快照 + file_changed 事件；截图多模态输入、工作区清单与全量/增量提示）
│   ├── work-history.ts     # 工作模式历史版本存储（~/.moe/work-history，每文件最近 20 版，去重/恢复）
│   ├── work-state.ts       # 工作模式运行状态与全量/增量判定（~/.moe/work-runs，行级 diff 与关键词/规模阈值）
│   ├── paths.ts            # 项目路径解析（向上查 package.json 定位根，解析 skills/ 目录）
│   ├── transports/
│   │   ├── pipe.ts         # named pipe + CBOR（Electron 模式）
│   │   └── http.ts         # http.Server + JSON + SSE（standalone 模式）
│   ├── models/
│   │   ├── llm.ts          # LLM 工厂（OpenAI/Anthropic 流式）+ undici 全局 Dispatcher
│   │   ├── providers.ts    # 提供商查询层（类型契约 + getProviderInfo/listProviders，无手写数据）
│   │   ├── providers.seed.json    # 提供商数据源（144 家专有元数据，手改入口；含 CC Switch 迁移预设）
│   │   ├── providers.generated.ts # 生成产物（由 scripts/generate-providers.mjs 生成，禁止手改）
│   │   ├── model-list.ts   # 获取提供商模型列表（GET /models + 显示名格式化）
│   │   └── usage.ts        # Token 用量统计
│   ├── skills/manager.ts   # 技能加载（YAML frontmatter + markdown）+ 触发匹配 + 旧模式系统提示
│   ├── skills/self-improving-erm.ts # self-improving ERM 只读投影器：解析 memory/corrections/projects/domains/archive/heartbeat 为实体关系快照（含无数据 demo 投影，绝不写文件）
│   ├── experts/manager.ts  # 专家内化：技能→内化手册（LLM/确定性压缩）+ refine/rollback + 版本历史
│   ├── experts/wiki.ts     # 知识底座物理存储：sources(manifest)/notes/wiki/MoE.md/schema 四层目录（旧 CLAUDE.md 自动改名 MoE.md） + 元数据重建
│   ├── experts/skill-supplement.ts # llm-wiki + skills 补充：schema/skills.json 挂载清单、运行时去路由限量「技能补充」段拼接、技能原文导入 sources/notes
│   ├── experts/wiki-migrate.ts # 旧布局自动迁移到 sources → notes → wiki → schema（core.md/topics/raw 等）
│   ├── experts/provenance.ts # provenance frontmatter 解析/序列化与 AI/HUMAN/HYBRID 状态机、validateProvenance
│   ├── experts/write-gate.ts # Quipu 式写时门控（唯一业务写入口）：preflight 角色/路径 + 证据真实性核验 + 冲突追加不覆盖 + 删除遗忘传播
│   ├── experts/wiki-graph.ts # LLM-Wiki 纯计算：slug、index.md 目录树文本、_graph.json 图谱构建
│   ├── experts/wiki-workflows.ts # llm-wiki 单向流工作流：ingest（sources+notes 草稿）/ compile（已确认 notes→wiki）/ update / healthcheck lint
│   ├── experts/governance.ts # 治理工具：审核锁 / MoE.md 版本校验 / 修订提案（baseVersion 乐观锁）/ 审计日志
│   ├── experts/index-evolution.ts # ERM 索引演化引擎：KeyStore（只动 index.json 不改正文）+ 正确性门控 + retrieved 真·选择性归因 + 渐进演化 + 检索
│   ├── experts/layer-routes.ts # 三件套内核 HTTP 路由（knowledge/source/review/wiki/compile/wiki/ingest/wiki/healthcheck/governance/lock/proposals/integrity/index）
│   ├── experts/launch.ts   # 运行时按 KeyStore 检索 notes/wiki 注入（retrieveExpertWiki 返回 text + retrieved，未审页标注 AI 草稿）
│   ├── experts/training.ts # 使用记录（含 retrieved）与复盘学习：教训写 notes/lessons.md 待审或提修订提案，MoE.md 仅人工/采纳提案可改
│   ├── experts/okf-types.ts # OKF v0.3 frontmatter 编解码 + 认知边 + 信任时效（verified.at ≥ generated.at 才有效）
│   ├── experts/okf-vault.ts # OKF 四层拓扑 + 保留文件（index/purpose/log）+ 索引重建
│   ├── experts/okf-lint.ts # OKF 严格只读审计（30+ 错误码：保留文件/时效/链接/替代链）
│   ├── experts/okf-query.ts # OKF 多字段 BM25 检索 + 1-hop 认知边权重 + deprecated 告警
│   ├── experts/okf-correct.ts # OKF 三态事实修订（权威页/转述/原文不动）+ SHA-256 CAS 原子写
│   ├── experts/okf-distill.ts # 会话/任务经历 → 证据固化 → 查重 → notes 待审草稿（不直写 wiki）
│   ├── experts/okf-routes.ts # OKF HTTP 路由（index/note/lint/query/duplicate/correct/approve/distill/save）
│   ├── experts/moe-snapshot.ts # MoE.md 事件驱动「当前状态快照」刷新（幂等 + 人工覆盖保护）
│   ├── missions/           # 自治专家（Mission）：目标 + 验收合同 → 自动多轮/定时推进（见 §2.5）
│   │   ├── types.ts        # Mission / 验收合同 / 计划 / 预算 / escalation 类型与归一化
│   │   ├── store.ts        # ~/.moe/missions 原子写 + 事件流（MOE_MISSIONS_DIR 可覆盖）
│   │   ├── context.ts      # AsyncLocalStorage 传递当前任务 id 给任务工具
│   │   ├── gates.ts        # 确定性验收命令（超时杀进程树 / 输出尾部 / 冻结路径 sha256 / 连续失败熔断）
│   │   ├── judge.ts        # LLM 判定（done/continue/wait/needs_user/blocked，fail-open）+ draftContract
│   │   ├── prompts.ts      # 启动/续跑/定时/判定提示词 + 自治规则（最小打扰、先自己解决）
│   │   ├── llm.ts          # 任务级模型解析（config.json activeModelId）+ 预检（缺 key 报错，localhost 豁免）
│   │   ├── next-run.ts     # nextRunAt 计算（once/interval/cron/self-paced）
│   │   ├── subtasks.ts     # 并行子 Agent 编排：git worktree 隔离 / 子任务汇总 / 唤醒父任务
│   │   ├── notify.ts       # webhook 通知（MOE_MISSION_WEBHOOK / config.missionWebhookUrl）
│   │   ├── runner.ts       # MissionRunner：跑一轮 → gate → judge → 状态/续跑/升级 + 状态控制 API
│   │   └── scheduler.ts    # 无人值守调度器（tick 扫描到期任务，并发上限默认 4 可配，任务级 inFlight 防重入）
│   ├── harness/           # Harness 组件化：按任务类型选型（提示片段 / 工具面收窄 / 确定性检查 / 复盘，见 §2.5）
│   │   ├── registry.ts    # profile 注册表（writing/research/code/general）：提示块 + 工具白名单 + 检查器 + 记忆策略
│   │   ├── checks.ts      # 确定性检查器（output_exists/word_count/truth_file_present/citation_present，硬软分级）
│   │   ├── usage.ts       # 复盘：每轮 profile 与检查表现写入 ~/.moe/harness/usage.jsonl
│   │   └── routes.ts      # harness HTTP 路由（profiles / select / usage）
│   ├── projects/         # 项目（工作区）层记忆：三层分离的中间层（见 §2.4.1）
│   │   ├── project-memory.ts # <workspace>/.moe/ 保留文件、OKF frontmatter、BM25、写门与信任时效
│   │   ├── project-distill.ts # 任务经历 → 项目级候选筛选 → 待审草稿
│   │   └── project-routes.ts # /api/project/* 路由
│   ├── finetune/        # 小说 txt 库与本地微调（见 §2.6）
│   │   ├── novel-db.ts # 每本一个 txt 落盘，JSON 真相源 + SQLite 索引，UTF-8/GB18030，sha256 去重
│   │   ├── environment.ts # 本地模型锁定、llama-server --lora、GPU 与 Python 训练依赖探测
│   │   ├── trainer.ts  # CPT/SFT 语料生成、QLoRA 训练配置与任务管理、适配器清单
│   │   ├── chat-corpus.ts # 真实对话抽取与 LLaMA-Factory SFT messages 数据集
│   │   ├── deai.ts     # Clean-Chunk 切块与本地 DeAI LoRA 去 AI 味（占位链路）
│   │   ├── novel-text.ts # train-novel 清洗与整章切窗移植（去广告/接行/标点/场景分隔/4000-6500 字切窗）
│   │   ├── novel-prepare.ts # 项目、命题→整章样本、5% 验证集、sft/cpt/passages/stats 落盘
│   │   ├── novel-premise.ts # 命题反推（OpenAI 兼容端点，premises.jsonl 断点续跑）
│   │   ├── novel-train.ts + novel-train-py.ts # bf16 LoRA 三档预设、显存门槛、训练脚本模板与任务管理
│   │   └── novel-routes.ts # /api/finetune/novel/* 路由
│   │   └── finetune-routes.ts # /api/finetune/* 路由
│   ├── worlds/           # HTML 世界：单文件 HTML 的收藏与打开（见 §2.7）
│   │   ├── store.ts      # ~/.moe/html-worlds/<id>/{index.html,meta.json} 导入/读取/改名/删除
│   │   ├── structure.ts  # 世界结构学习：静态抽出引擎/能力/场景对象/着色器/地面平面 → structure.json
│   │   └── routes.ts     # /api/worlds/* 路由（含 learn / structure）
│   ├── tools/                  # 内置工具集（registry 注册 56 个：含任务 4 工具、OCR 4 工具、expert_forge 按需构建专家，技能工具随目录动态；见 §11）
│   │   ├── registry.ts         # 工具注册表（registerTool 动态注册 + getAllTools 门控装配）
│   │   ├── pipeline.ts         # prepare→execute→finalize 管道 + 大输出落盘
│   │   ├── workspace.ts        # write_file / edit_file（路径校验 + mtime 陈旧拒绝 + diff）
│   │   ├── read-file.ts        # 多模态 read_file（图片/PDF/ipynb + offset/limit/pages）
│   │   ├── grep.ts             # rg 驱动 grep（JS 兜底 + 全参数透传）
│   │   ├── glob.ts             # 递归 glob
│   │   ├── bash.ts             # bash（只读命令自动放行 + 后台 job + runShell 共享）
│   │   ├── powershell.ts       # powershell（仅 Windows isEnabled）
│   │   ├── web-fetch.ts        # web_fetch（prompt 必填；与内置浏览器一致时优先读渲染后 DOM 快照）
│   │   ├── web-search.ts       # web_search（allowed/blocked_domains 过滤）
│   │   ├── browser-tools.ts    # browser_list/click/input/scroll/exec（网页操作，经反向 IPC）
│   │   ├── browser-exec.ts     # execInBrowser：向主进程发起网页 JS 执行
│   │   ├── git-tools.ts        # git_status / git_diff / git_log / git_commit
│   │   ├── notebook-edit.ts    # .ipynb 编辑（replace/insert/delete）
│   │   ├── screenshot.ts       # 截屏（主屏 / headless url）
│   │   ├── ocr.ts              # 内置 OCR（Xiaomi-OCR-0 本地推理，提示词/参数移植官方 MCP，回环端点限制）
│   │   ├── project-memory-tools.ts # project_remember / project_recall / project_truth
│   │   ├── tasks.ts            # task_create/get/list/update/stop（~/.moe/tasks.json）
│   │   ├── cron.ts             # cron_create/list/delete + 调度器
│   │   ├── mission-tools.ts    # mission_create / mission_update / mission_spawn / mission_report / mission_ask / mission_answer / mission_gate / resource_request（自治任务工具）
│   │   ├── resource-tools.ts   # skill_manage / skill_install / mcp_install（资源自给 + 安装前静态扫描）
│   │   ├── ask-user.ts         # ask_user（复用权限弹窗通道）
│   │   ├── agent-tool.ts       # agent（递归子代理 + 后台化）+ agent_get_status / agent_cancel
│   │   ├── context-tools.ts    # context_view / context_edit（模型自管上下文，实验）+ formatContextMeter 用量计量表
│   │   ├── plan-mode.ts        # enter/exit_plan_mode
│   │   ├── diff.ts             # LCS 行级 diff（write_file/edit_file 输出侧）
│   │   ├── mcp.ts              # MCP 静态工具 + 动态注册 mcp-<server>-<tool> + connect/disconnectMcpServer
│   │   └── mcp-client.ts       # MCP JSON-RPC 2.0 over stdio 客户端
│   ├── store/
│   │   ├── io.ts           # 原子 JSON 读写（临时文件 + rename）+ sessionId 净化
│   │   ├── config.ts       # 配置存储 + 字段级合并（models 按 id upsert）
│   │   └── memory.ts       # 会话记忆 + 摘要压缩
│   ├── routing/gateway.ts  # 本地模型网关：/v1/models + /v1/chat/completions、聚合模型目录、故障转移队列、熔断器
│   ├── hooks/
│   │   ├── postSamplingHooks.ts  # T1.3 采样后副动作注册表（记忆提取/摘要/审计，失败隔离）
│   │   └── nota.ts         # Nota 生命周期钩子：三语义执行器（emit 通知 / serial 决策链 / waterfall 值链）
│   └── vendor/cbor/        # CBOR 编解码（pi 项目严格 RFC 8949 子集，MIT，零依赖）
│       ├── encoder.ts
│       ├── decoder.ts
│       ├── options.ts
│       └── LICENSE
├── tests/                  # 后端测试（tsc 编译到 dist/tests/；源码通过 ../backend 导入）
│   ├── test.ts             # 后端冒烟测试脚本（1125 断言，含多 Agent 并行编排与 worker 合同/决策门、worktree 卫生、记忆维护与只读巡检、事件触发自动化、SQLite 索引镜像与契约指南、daemon 端点所有权、工作模式、文件夹引用、文件树重命名/删除、专家评测、本地路由、模型自管上下文、主对话重试、自治任务目标内核与后台服务/token 鉴权、资源自给工具、入站 webhook 触发、Web 面板静态托管、消息网关测试、六时钟延迟日志与 replay、多专家协作与按需构建专家、专家三件套内核（llm-wiki 四层底座与 provenance 单向流、ERM KeyStore 与 retrieved 选择性归因、Quipu 写时门控证据核验与冲突追加/遗忘传播、MoE.md 人工专属写权）、OKF v0.3 记忆层（frontmatter 时效 / BM25 检索 / 三态修订 / 会话蒸馏）、harness 组件化（profile 选型 / 工具面收窄 / 确定性检查 / 复盘）、项目层记忆（工作区 .moe/ 与三层分离）、小说 txt 库与 LLaMA-Factory 微调、整章文风训练（train-novel 清洗切窗 / 命题反推 / bf16 LoRA 预设与显存门槛）、html 世界（单文件 HTML 导入 / 读取 / 改名 / 删除与路由、世界结构学习））
│   └── verify-tools.ts     # 工具适配验证脚本（381 断言：元数据一致性 + 动态注册 + 落盘 + MCP 端到端）
├── dist/                   # 编译产物（gitignore）：dist/backend/ + dist/tests/ + dist/electron/（tsc -b，含 .js + .d.ts）+ index.html + assets/（vite build）
├── dist-package/            # 打包产物（gitignore）：MoE-Setup-<ver>.exe + win-unpacked/（免安装版）
├── logs/                    # 本地运行/构建日志归档（gitignore）
├── scripts/                # generate-providers.mjs + build-launcher.mjs（C# 启动器编译）+ dev-cert.ps1（本地自签名证书）+ electron-sign.cjs（自定义签名钩子）+ dist-win.mjs（Windows 打包入口）+ stop-service.mjs（停止后台常驻服务）+ replay.mjs（六时钟延迟 replay CLI）+ hooks/pre-commit
├── resources/              # 应用资源（icon.png 应用图标，BrowserWindow icon 引用）
├── skills/                 # 内置技能目录（每个子目录含 SKILL.md；用户自建/安装的技能在 ~/.moe/skills）
├── eslint.config.mjs       # ESLint 9 flat config
├── .prettierrc.json        # Prettier 配置（单引号、无分号、2 空格、行宽 100）
├── tsconfig.json           # 前端 TS 配置（lib ES2022，include src）
├── .npmrc                 # save-exact=true + min-release-age=2（供应链硬化）
├── package.json            # 脚本：dev / dev:electron / build:backend / build:electron / start-backend / build / generate:providers / refresh:providers / check:providers / lint / format
├── start-backend.js        # 独立启动后端（spawn daemon --port，HTTP 模式）
└── README.md
```

---

## 10. 维护者与更新策略

- **维护者**：项目作者（GitHub: [literature95/MOE](https://github.com/literature95/MOE)）
- **许可证**：MIT；vendor CBOR 为 MIT（pi 项目）
- **文档同步策略**：每次功能开发完成**必须同步更新本 README**（项目规则）。文档与代码不一致时，以代码为准并立即修订文档。
- **代码基线**：`tsc --noEmit`（前端 + 后端 + electron）/ `eslint .` / `prettier --check` 三项须全绿。
  - 前端：`npx tsc --noEmit -p tsconfig.json`
  - 后端：`npx tsc --noEmit -p backend/tsconfig.json`
  - electron：`npx tsc --noEmit -p electron/tsconfig.json`
  - lint：`npm run lint`
  - 格式：`npm run format:check`
  - 提供商目录：`npm run check:providers`（改动 `providers.seed.json` 后须 `npm run generate:providers` 并提交生成产物）
- **提交规范**：Conventional Commits（`feat:` / `fix:` / `docs:` / `refactor:` 等）
- **后续计划**：
  - `@` 提及补全（文件路径 / 技能名）
  - 文件编辑器语法高亮
  - 多会话管理（重命名、删除、导出）
  - 技能市场与插件体系
  - LSP 集成 / Worktree 隔离（暂缓，见 §11.4）
- **已完成里程碑**：内置工具集扩展（12 → 31 工具 + MCP 动态工具，分 5 阶段，详见 [docs/plan.md](docs/plan.md) 与 §11）；代理环境变量透传（`HTTP_PROXY`/`HTTPS_PROXY` → undici Dispatcher，见 §8.1）；内置浏览器面板（右栏 Globe 按钮触发，Electron 模式用原生 `WebContentsView` 渲染，浏览器模式回退 iframe + 后端 `/api/web/fetch` 纯文本，大模型调用 `web_fetch`/`open_browser` 时经 `tool_start` 事件自动打开网址，见 [BrowserPanel.tsx](desktop/src/components/workspace/BrowserPanel.tsx)；DOM 快照改为事件驱动 + 防抖）；**桌面端打包分发**（`npm run dist:win` 产出 Windows x64 NSIS 安装包 + 免安装版，见 §3.4）；面板拖拽统一为 `useResizablePanel`，聊天流/首向导/权限弹窗/恢复条拆分为独立 hook 与组件；**自治专家（Mission）M1 + M2 + M3 + M4**（目标 + 验收合同 → 自动多轮/定时推进：确定性 gate 冻结防作弊 + LLM judge + 预算/熔断 + escalation 收件箱 + daemon 调度器 + webhook 通知 + 专家页；后台服务脱离桌面端生命周期常驻复用 + `server.json` + HTTP token 鉴权 + 开机自启；资源自给 `skill_manage`/`skill_install`/`mcp_install` + 静态扫描护栏 + 用户技能目录合并加载；入站 webhook 触发任务、关键里程碑时间线、M4 跨端（daemon 托管 Web 面板 + 手机同源访问 + 企微/钉钉/飞书/ntfy 出站 + Telegram 双向命令），见 §2.5）。

---

## 11. 内置工具集（含自治任务 6 工具 + MCP 动态）

> 设计范式对齐 Claude Code：每个工具带 6 项元数据（`validateInput`/`isReadOnly`/`isDestructive`/`getPath`/`isEnabled`/`maxResultSizeChars`）+ 4 项分类标记（`category`/`planSafe`/`needsWorkspace`/`visualInput`），权限与 plan 放行由元数据推导，不再硬编码字符串集合。注册表 [tools/registry.ts](desktop/backend/tools/registry.ts) `getAllTools()` 按 `isEnabled`/`needsWorkspace` 门控装配。

### 11.1 工具清单

| 类别     | 工具                                                                                          | 说明                                                                                                                                                          |
| -------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 文件     | `read_file` `write_file` `edit_file` `notebook_edit`                                          | 多模态读（图片/PDF/ipynb）；写/编辑输出侧行级 diff；edit 必须先 read + mtime 陈旧拒绝 + `replace_all`                                                         |
| 搜索     | `grep` `glob`                                                                                 | rg 驱动 + JS 兜底，全参数透传（`-A/-B/-C/-i/-n/type/glob/output_mode/head_limit/offset`）                                                                     |
| Shell    | `bash` `powershell`                                                                           | 共享 `runShell`；只读命令（git status/ls/pwd）自动放行；后台 job（上限 3）+ 大输出落盘；powershell 仅 Windows `isEnabled`                                     |
| 执行     | `git_status` `git_diff` `git_log` `git_commit`                                                | git 四件套，`git_commit` spawn 参数数组防注入                                                                                                                 |
| Web      | `web_fetch` `web_search`                                                                      | `web_fetch` 的 `prompt` 必填；`web_search` 支持 `allowed_domains`/`blocked_domains`                                                                           |
| 网页操作 | `open_browser` `browser_list` `browser_click` `browser_input` `browser_scroll` `browser_exec` | `open_browser` 在内置浏览器打开网页；`browser_*` 通过反向 IPC 通道让模型在网页上操作（列元素/点击/输入/滚动/执行任意 JS），用于"模型直接在网页里写小说"等场景 |
| 任务     | `task_create` `task_get` `task_list` `task_update` `task_stop`                                | 落盘 `~/.moe/tasks.json`                                                                                                                                |
| 自动化   | `cron_create` `cron_list` `cron_delete`                                                       | 5 段 cron 解析 + 调度器，executor 由 `chat.ts` 注入后台 `runTurn`                                                                                             |
| 自治任务 | `mission_create` `mission_update` `mission_spawn` `mission_report` `mission_ask` `mission_answer` `mission_gate` `resource_request` | 对话里开任务 / 任务内追加验收项·游标·交付物·记忆·触发规则 / 派发并行子 Agent / 子 Agent 回执·提问·回答·决策门 / 最小打扰地向用户升级（见 §2.5） |
| 资源自给 | `skill_manage` `skill_install` `mcp_install`                                                  | 自建/修改/删除用户技能 / 从 Git 或 SKILL.md 直链安装（安装前静态扫描）/ 添加或移除 MCP server 并即时连接（见 §2.5）                                          |
| 编排     | `agent` `agent_get_status` `agent_cancel`                                                     | 递归子代理（explore/verification/general-purpose）+ 后台化（并发 3）+ 状态/取消                                                                               |
| 提问     | `ask_user`                                                                                    | 复用权限弹窗 `wait/respond` 通道，questions 1-4 项，60s 超时回退                                                                                              |
| Plan     | `enter_plan_mode` `exit_plan_mode`                                                            | 只读探索 + 计划落盘资产（`<sid>-<n>.md`）；exit 可选 `allowedPrompts: ["Tool:pattern"]` 类级预授权（source:'plan'，会话级自动清空）；exit 须权限链 allow      |
| GUI      | `screenshot`                                                                                  | 无 url=主屏 CopyFromScreen PNG；有 url=headless Edge/Chrome；默认 ask                                                                                         |
| MCP      | `mcp_list_resources` `mcp_read_resource` `mcp__*`（动态）                                     | 见 §11.3                                                                                                                                                      |

### 11.2 权限矩阵

权限级别由元数据 + [permissions.ts](desktop/backend/permissions.ts) `decide()` 决策链推导（显式覆盖 ∪ 元数据合并）：

| 级别                               | 工具                                                                                                                                                                                                                         |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| readonly + planSafe + 子代理可见   | `read_file` `grep` `glob` `web_fetch` `web_search` `open_browser` `browser_list` `browser_click` `browser_input` `browser_scroll` `browser_exec` `git_status` `git_diff` `git_log` `task_get` `task_list` `agent_get_status` |
| 工作区内 allow（写）               | `write_file` `edit_file` `notebook_edit` `task_create` `task_update`                                                                                                                                                         |
| 默认 ask                           | `git_commit` `task_stop` `agent_cancel` `screenshot` `cron_create` `cron_delete` `exit_plan_mode` `mission_create` `skill_install` `mcp_install` 全部 `mcp__*` |
| 无条件 allow                       | `enter_plan_mode` `ask_user` `mission_update` `mission_spawn` `mission_report` `mission_ask` `mission_answer` `mission_gate` `resource_request` `skill_manage` |
| 现有决策链（危险命令硬规则 + ask） | `bash` `powershell` `agent`（含后台）                                                                                                                                                                                        |

> `getPath` 元数据提供精确路径判定，取代旧版 `hasPathEscape` 猜参数；`isReadOnly` 命中时权限引擎自动放行（bash 的 git status/ls 等）。plan 模式仅放行 `planSafe` 集，写/执行类一律要求批准。

### 11.3 MCP 动态工具（stdio）

- **协议**：[mcp-client.ts](desktop/backend/tools/mcp-client.ts) 实现 JSON-RPC 2.0 over stdio（newline 帧），完成 `initialize` 握手 + 请求超时 + stderr 尾巴 + 断连 `rejectAll`
- **配置**：优先 `.moe/mcp.json`（项目级），回退 `~/.moe/mcp.json`（用户级）；参考 `.moe/mcp.json.example`
- **动态注册**：[mcp.ts](desktop/backend/tools/mcp.ts) `ensureMcp()` 幂等异步装配，`registerServerTools()` 把服务器 `listTools` 结果注册为 `mcp__<服务器>__<工具>`（inputSchema → parameters 直映射）；MCP 工具**一律默认 ask**（不入安全集），**子代理不可见**（`category:'mcp'` 过滤）
- **管理 UI**：设置面板 MCP tab（[McpTab.tsx](desktop/src/components/settings/McpTab.tsx)）显示配置路径 / 连接状态 / 动态工具；后端 `GET /api/mcp/status` 快照
- **端到端测试**：[scripts/mock-mcp-server.js](desktop/backend/scripts/mock-mcp-server.js) 提供 echo/add 工具 + resources，`verify-tools.js` [18] 段覆盖

### 11.4 明确不做（暂缓）

LSP 集成、Worktree 隔离、伪终端、TodoWrite（由 task 工具覆盖）、ToolSearch（工具少无收益）、Sleep/Proactive/Brief、ConfigTool、SendMessage/Team/swarm、图片处理全套、REPL。
