# MOE Agent

> 一句话定义：MOE Agent 是一款**零框架、本地优先**的桌面 AI 助手，把「聊天、工作区理解、文件操作、技能扩展」整合成一个可直接运行的 Electron 应用，后端为独立 daemon 子进程，按部署形态在 **named pipe + CBOR**（Electron）与 **HTTP + JSON**（浏览器/standalone）双通道间自动切换。

---

## 1. 项目名称与一句话定义

- **项目名称**：MOE Agent（`moe-agent`）
- **一句话定义**：见上方引用块。
- **当前阶段**：可运行的基础能力集——模型可在上下文中读取、理解并操作本地工作区文件，通过技能机制增强任务执行；已具备记忆、用量统计、摘要压缩、网页视图嵌入。

---

## 2. 核心上下文（技术栈、依赖关系、模型兼容性）

### 2.1 技术栈

| 层       | 技术                                                        | 说明                                                                                                                                          |
| -------- | ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| 前端     | React 18 + TypeScript + Vite 5 + Tailwind CSS 3 + Zustand 4 | `tsconfig.json`（`lib: ES2022`），Vite 负责构建                                                                                               |
| 后端     | Node.js 原生 `http` + `net` + `fetch`/undici                | **零框架**（无 Express/Fastify/LangChain），全部 TypeScript，`tsc -b` 编译到 `dist/`                                                          |
| 桌面     | Electron 33                                                 | 主进程 spawn 后端 daemon 子进程 + named pipe IPC；一体化自定义顶栏（logo+标题+菜单同一行，`titleBarStyle:hidden` + overlay 保留系统窗口按钮） |
| 序列化   | CBOR（vendor pi 项目严格 RFC 8949 子集，MIT，零依赖）       | 仅用于 IPC 二进制协议；HTTP 走 JSON                                                                                                           |
| 依赖管理 | npm                                                         |                                                                                                                                               |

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
- **协议 v2**：`[4-byte BE length][CBOR payload]`，消息类型 `ready / call / response / stream:start / event / stream:end / stream:cancel`

### 2.2.1 Turn-based 循环（分层实现，见 TURN-BASED-LOOP.md）

后端核心为分层 turn-based 循环，依赖严格向下、各层独立可测：

```text
Layer 0  types.ts            事件/类型契约（AgentEvent / ChatEvent / ToolDef）
Layer 1  models/llm.ts       astream 流式 + stopReason + AbortSignal（fetch/读循环双重中止）
Layer 2  tools/pipeline.ts   prepare → execute → finalize 三阶段管道（校验/并行/截断/失败当数据）
Layer 3  chat.ts             turn-based 双层循环 + length 三级恢复 + 循环顶部压缩
Layer 4  agent.ts            runTurn 纯函数 + TurnAgent（steering/followUp 队列 + retry 退避 + continue）
Layer 5  permissions.ts      权限决策链（危险命令硬规则 / 规则持久化 / 弹窗 / auto classifier）
Layer 6  tools/plan-mode.ts  plan mode（enter/exit 两工具：只读探索 + 计划写盘回注）
Layer 7  store/compaction.ts 上下文压缩（固定五段摘要 + 熔断 + 反应式 413 重试）
Layer 8  tools/agent-tool.ts 子 agent（递归 runTurn + explore/verification/general-purpose 内置）
Layer 9  store/session.ts    turn 级 save point + 崩溃恢复（resume）
```

- 循环引擎：`streamChat`（HTTP/IPC 共用）与 `runTurn`（子 agent / continue / SDK 复用）双入口
- 事件协议：`turn_start/end`、`permission_request`（弹窗）、`tool_start/update/end`、`compact`、`agent_start/end`
- 权限：`permission_mode = default / auto / bypass / plan`，危险命令任何模式不可绕过；`POST /api/permission` 响应弹窗
- 持久化：turn 级 save point 独立于 memoryMode 始终写入，`GET /api/sessions/resume` 暴露崩溃现场，`resume=true` 续跑不走 LLM 重放

### 2.3 模型兼容性

内置 **62 个提供商**（[backend/models/providers.ts](backend/models/providers.ts)），按 `api_format` 分两种调用协议：

| `api_format`  | 协议                                                           | 代表提供商                                                                |
| ------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `openai_chat` | OpenAI Chat Completions（`/chat/completions`，SSE `data:` 行） | OpenAI、DeepSeek、Kimi、通义千问、智谱、豆包、OpenRouter、Ollama 等 60 个 |
| `anthropic`   | Anthropic Messages（`/v1/messages`，`content_block_*` 事件）   | Anthropic 官方                                                            |

按 `category` 分类：

- `official`：OpenAI / Anthropic / Google Gemini
- `cn_official`：DeepSeek / Kimi / 通义千问 / 智谱 GLM / 百炼 / StepFun / MiniMax / 豆包 / 百度千帆 / BytePlus / 小米 MiMo / Longcat / KAT-Coder
- `aggregator`：OpenRouter / SiliconFlow / AiHubMix / Nvidia NIM / Together AI 等 20+
- `third_party` / `cloud_provider`：xAI / Azure / AWS Bedrock 等
- `local`：Ollama（`http://localhost:11434/v1`）

**能力标记** `capabilities`：`vision`（图像输入）、`tool_calling`（函数调用）、`streaming`。Anthropic 格式由 [backend/models/llm.ts](backend/models/llm.ts) 的 `_streamAnthropic` 自动完成 OpenAI ↔ Anthropic 消息/tool 结果格式互转。

---

## 3. 快速开始（最小化执行路径）

### 3.1 环境要求

- **Node.js >= 18**（daemon 使用原生 `fetch`、`AbortSignal.timeout`、`crypto.randomUUID`）
- Electron 33（开发依赖，自动安装）

### 3.2 安装

```bash
npm install
```

### 3.3 三种启动路径（按用途选其一）

```bash
# ① 桌面应用（推荐）：named pipe + CBOR，无需手动起后端
npm run dev:electron

# ② 单独起后端（HTTP 模式，供浏览器/前端联调）
npm run start-backend      # 等价于 node start-backend.js

# ③ 仅起前端（需后端已运行，HTTP 模式）
npm run dev
```

**最小化执行路径**（首次跑通）：

```bash
npm install
npm run dev:electron        # 自动 build:backend + build:electron → spawn daemon → 开窗
# 启动后弹出设置向导（每次启动都弹）→ 选模型/角色/记忆/技能 → 点完成进入主界面 → 发消息
```

> **首向导行为**：`src/App.tsx` 中 `showSetup` 初值为 `true`，每次启动都弹出 4 步向导（模型 → 角色 → 记忆 → 技能），用户点「完成」后关闭进入主界面。向导用于快速引导新用户配置，已配置的用户可快速点完跳过。

> **模型选中态**：Step 0「已有模型」列表点击某条卡片后，`selectedModelId` 标记当前选中项，卡片背景变蓝（`var(--accent)` #6366f1）、边框同色、文字反白，便于辨识当前正在编辑的模型；未选中项保持默认卡片色（`var(--card-bg)`）。

> **角色/记忆/技能步骤不自动跳转**：向导各步（Step 1 角色、Step 2 记忆、Step 3 技能）点击卡片仅选中变蓝（`var(--accent)`），不自动 `setStep` 跳到下一步；用户需手动点底部「下一步 →」推进，便于在同一步内反复对比/切换选项。Step 0 的「添加并继续」按钮仍显式跳转（按钮文案即语义）。

`dev:electron` 流程：`tsc -b backend/tsconfig.json` + `tsc -b electron/tsconfig.json`（Project References，backend 生成 `.d.ts` 供 electron 引用类型，避免把 backend 源码拉进 electron 编译）→ 产物统一输出到 `dist/backend/` + `dist/electron/`（源码目录只有 `.ts`）→ Electron 主进程（`dist/electron/main.js`）用 `ELECTRON_RUN_AS_NODE=1` spawn `dist/backend/daemon.js --pipe <path>` → `ipc-bridge.js` 连接 pipe → 创建窗口。watchdog 在 daemon 崩溃后 1s 自动重启。

> **通道由部署形态决定**：Electron 模式下 preload 注入 `window.electronAPI.api`，`src/api.ts` 的 `isIPCMode()` 返回 `true` 走 pipe；浏览器下为 `false` 走 HTTP。

---

## 4. 环境变量与强制配置项

### 4.1 环境变量

| 变量                         | 作用                                                           | 设置位置                            | 默认                             |
| ---------------------------- | -------------------------------------------------------------- | ----------------------------------- | -------------------------------- |
| `MOE_PORT`                   | standalone HTTP 端口                                           | `start-backend.js` 读取             | `8720`                           |
| `ELECTRON_RUN_AS_NODE`       | 让 Electron 进程以纯 Node 方式运行 daemon 脚本（dev/打包均可） | `electron/main.ts` spawn 时设为 `1` | 未设置                           |
| `HTTP_PROXY` / `HTTPS_PROXY` | —                                                              | —                                   | **当前未自动读取**（见 §8 避坑） |

### 4.2 强制配置项（应用内「设置」面板）

| 配置                             | 是否必须 | 说明                                                         |
| -------------------------------- | -------- | ------------------------------------------------------------ |
| `provider` + `api_key` + `model` | **是**   | 发消息/测试连接前必须配置；`base_url` 缺省取 provider 默认值 |
| `workspace`                      | 否       | 文件工作区路径；不选则 `@file:` 注入与文件工具不可用         |
| `activeSkills`                   | 否       | 启用的技能名列表                                             |
| `memoryMode`                     | 否       | `off` / `basic` / `summary`，默认 `off`                      |

> 模型配置按 `id` 唯一存储在 `models` 数组，`activeModelId` 指向其中一条；发 chat / 测试连接时按 id 派生 `provider/baseUrl/apiKey/model`，单一数据源不冗余同步。

### 4.3 数据目录（持久化，跨 dev/prod 共享）

```
~/.moe-agent/
├── config.json     # 配置（models、activeModelId、workspace、memoryMode 等）
├── roles.json      # 自定义角色
└── sessions/<session_id>.json   # 会话记忆
```

所有 JSON 写入采用**原子写**（临时文件 + `fs.renameSync`），见 [backend/store/io.ts](backend/store/io.ts)。

---

## 5. API / 函数签名

### 5.1 HTTP 端点（standalone 模式）

daemon 在两种传输层下暴露**同一套路由**（[backend/router.ts](backend/router.ts) 单一数据源，21 个非流式 + 1 个流式）：

| 方法  | 路径                            | 入参                                                           | 出参                                                   |
| ----- | ------------------------------- | -------------------------------------------------------------- | ------------------------------------------------------ |
| GET   | `/api/health`                   | —                                                              | `{ status: 'ok' }`                                     |
| GET   | `/api/models/providers`         | —                                                              | `{ providers: Record<id, ProviderInfo> }`              |
| GET   | `/api/skills`                   | —                                                              | `{ skills: Skill[] }`                                  |
| GET   | `/api/models/usage`             | —                                                              | `UsageInfo`（by_model/by_provider/total_tokens...）    |
| GET   | `/api/config`                   | —                                                              | `ConfigData`                                           |
| PUT   | `/api/config`                   | body: `ConfigData`                                             | `{ ok: true }`                                         |
| PATCH | `/api/config`                   | body: partial `ConfigData`                                     | `{ ok: true, config: ConfigData }`                     |
| GET   | `/api/roles`                    | —                                                              | `{ roles: RoleData[] }`                                |
| PUT   | `/api/roles`                    | body: `{ roles: RoleData[] }`                                  | `{ ok: true }`                                         |
| GET   | `/api/messages`                 | query: `session_id`                                            | `{ messages: ChatMessage[] }`                          |
| GET   | `/api/sessions`                 | —                                                              | `{ sessions: SessionInfo[] }`                          |
| GET   | `/api/memory/usage`             | query: `session_id?`                                           | `{ used_bytes, capacity_bytes, percent, turn_count? }` |
| POST  | `/api/memory/compress`          | body: `{ session_id, provider?, base_url?, api_key?, model? }` | `{ ok, summary? }`                                     |
| POST  | `/api/test`                     | body: `{ provider, base_url, api_key, model }`                 | `{ ok, latency_ms?, model?, error? }`                  |
| GET   | `/api/workspace/tree`           | query: `ws_path, show_all?`                                    | `{ tree: TreeNode[] }`                                 |
| GET   | `/api/workspace/subtree`        | query: `ws_path, dir_path, show_all?`                          | `{ tree: TreeNode[] }`                                 |
| GET   | `/api/workspace/search`         | query: `ws_path, q, limit?, show_all?`                         | `{ results: FileSearchResult[] }`                      |
| GET   | `/api/workspace/search-content` | query: `ws_path, q, limit?, show_all?`                         | `{ results: FileSearchResult[] }`                      |
| GET   | `/api/workspace/read`           | query: `ws_path, file_path`                                    | `{ content, error }`                                   |
| POST  | `/api/workspace/write`          | body: `{ ws_path, file_path, content }`                        | `{ ok, error }`                                        |
| GET   | `/api/web/fetch`                | query: `url`                                                   | `{ title, content, blocks, error }`                    |
| POST  | `/api/chat`                     | body: `{ message, session_id, config }`                        | SSE 流（见 5.3）                                       |

> IPC 模式下：非流式走 `call` → `response`；`/api/chat` 走 `stream:start` + `event`+ + `stream:end`。

> `/api/memory/usage` 兜底逻辑：`session_id` 为空或会话文件不存在（新会话/过期 sessionId）时返回**全局用量**（汇总 `sessions/` 下所有文件，`capacity = 会话数 × 1MB`）。`MemoryRing`(SVG 环) 与 `MemoryTab`(div 进度条) 均调用 `fetchMemoryUsage(config.sessionId)` 同一数据源，且 `MemoryTab` 不再硬编码 1MB 容量而改用后端返回的 `capacity_bytes`，保证两端显示一致同步。

### 5.2 关键 TypeScript 签名

```ts
// backend/chat.ts —— 流式聊天核心
interface ChatConfig {
  provider?: string
  base_url?: string
  api_key?: string
  model?: string
  temperature?: number
  workspace?: string
  active_skills?: string[]
  system_prompt?: string
  memory_mode?: string // 'off' | 'basic' | 'summary'
  memory_turns?: number
}

type ChatEvent =
  | { type: 'session'; session_id: string }
  | { type: 'token'; content: string }
  | { type: 'tool_start'; name: string; args: Record<string, unknown> }
  | { type: 'tool_end'; name: string; result: string; ok: boolean }
  | { type: 'choices'; choices: unknown[] }
  | { type: 'done' }
  | { type: 'error'; message: string }

function streamChat(
  message: string,
  session_id: string,
  config: ChatConfig
): AsyncGenerator<ChatEvent>

// backend/models/llm.ts —— LLM 工厂
function getLLM(config: LLMConfig): LLM
// LLM.astream(messages, tools?) => AsyncGenerator<{type:'token',content} | {type:'complete',content,tool_calls}>
function configureDispatcher(config?: { proxy?; connectTimeout?; headersTimeout? }): void
```

### 5.3 流式事件（前端 `ChatStreamEvent`）

前端 [src/api.ts](src/api.ts) 把后端 `ChatEvent` 透传为判别式联合，消费端按 `event.type` 收窄：

| `type`       | 字段           | 含义                              |
| ------------ | -------------- | --------------------------------- |
| `session`    | `session_id`   | 会话 id（首次发消息懒生成，UUID） |
| `token`      | `content`      | 流式 token 增量                   |
| `tool_start` | `name`, `args` | 工具调用开始                      |
| `tool_end`   | `result`, `ok` | 工具调用结束                      |
| `choices`    | `choices`      | 模型返回的可选分支                |
| `error`      | `message`      | 错误（流不中断，继续可收）        |
| `done`       | —              | 流结束                            |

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
- **PATCH 字段级合并**（[backend/store/config.ts](backend/store/config.ts)）：标量覆盖、`models` 按 `id` upsert（编辑单个模型不冲掉其他模型）、其余数组整表替换，避免并发覆盖丢字段
- **页面隐藏/关闭**：强制 flush 防抖队列，`keepalive` 保证卸载时请求仍能发出
- **磁盘写入**：config / roles / sessions 全部原子写（临时文件 + `fs.renameSync`），共享 [backend/store/io.ts](backend/store/io.ts)

### 6.3 安全与隐私

- **路径越界保护**：`workspace/read`、`workspace/write`、`workspace/subtree` 一律校验 `path.resolve` 结果必须以 `base + path.sep` 开头，防 `../` 逃逸
- **文件读取限制**：单文件 1MB（`MAX_READ_BYTES`），前 8KB 含 `\0` 判定为二进制拒绝文本展示
- **`shell:openExternal`**：仅允许 `http(s)://`，阻止 `file://` 等协议
- **数据流**：所有数据本地存储；API key 明文存于 `~/.moe-agent/config.json`；**仅与用户配置的 LLM 提供商通信**，无任何遥测/上报
- **CORS**：HTTP 传输层对 loopback 开放必要头，仅本机访问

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
2. **API key 明文存储**：`~/.moe-agent/config.json` 不加密，多用户/共享机器注意权限。
3. **backend IDE 报模块解析错误**：后端 tsconfig 必须是 `backend/tsconfig.json`（默认名 + 最近位置），否则 IDE 用根 `tsconfig.json`（前端）归属 backend 文件会误报 `./store/memory` 找不到。改完后 `Ctrl+Shift+P → TypeScript: Restart TS Server`。
4. **编译产物 gitignore**：`dist/` 为 `tsc -b`（Project References）+ `vite build` 统一输出目录，含 backend/electron 的 `.js` + `.d.ts` + `.tsbuildinfo` + 前端产物，已 gitignore；源码目录（`backend/`、`electron/`）只有 `.ts`。改 `.ts` 后需 `npm run build:backend` / `npm run build:electron`（`dev:electron` 与 `build` 已自动编译两者）。
5. **daemon 端口冲突**：standalone 模式 8720 被占时，用 `MOE_PORT=8721 node start-backend.js`。
6. **Electron 模式不见 HTTP 请求是正常的**：Electron 模式走 named pipe，DevTools Network 面板**不应**出现 `127.0.0.1:8720`；若出现说明 `isIPCMode()` 失败（preload 未注入 `electronAPI.api`），检查 preload 路径与 contextIsolation。
7. **Anthropic 格式 tool 转换**：`_streamAnthropic` 自动把 OpenAI 的 `tool`/`tool_calls` 互转；`max_tokens` 默认 8192，可在 `config.max_tokens` 覆盖（`/api/chat` 的 config 或 `~/.moe-agent/config.json` 均可），长输出场景按需调大。
8. **流式请求不重试**：`/api/chat` 网络抖动失败不会自动重试（避免重复消费/重复扣费），由前端 UI 提示用户重发。
9. **skills 目录路径漂移（Scheme B 遗留）**：`/api/skills` 与 `streamChat` 读取技能目录时，**不能**用 `path.join(__dirname, '..', 'skills')`——Scheme B 后编译产物在 `dist/backend/`，该路径会解析到不存在的 `dist/skills`，导致前端显示「暂无能力」。必须用 [backend/paths.ts](backend/paths.ts) 的 `getSkillsDir()`：向上查找 `package.json` 定位项目根再拼 `skills/`，与编译输出深度解耦。`router.ts` 与 `chat.ts` 共用此函数。
10. **API 响应禁用缓存**：`http.ts` 的 `json()` 统一设 `Cache-Control: no-store`。动态数据（config/skills/models/roles/messages）绝不缓存，否则修复后端后浏览器仍命中旧空响应（如 `/api/skills` 旧的 `{"skills":[]}`），前端恒显「暂无能力」。改后端需重启 daemon + 浏览器硬刷新（Ctrl+Shift+R）清旧缓存。

---

## 9. 文件树结构（核心文件说明）

```text
MOE/
├── electron/               # Electron 主进程与 preload（TypeScript 源码，tsc -b 编译到 dist/electron/）
│   ├── tsconfig.json       # electron TS 编译配置（include electron/**/*.ts，lib ES2022+DOM）
│   ├── main.ts             # 主进程入口：spawn daemon + watchdog + IPC handlers + 窗口管理
│   ├── ipc-bridge.ts       # named pipe 客户端：帧解析 + 请求/流关联 + 指数退避重连
│   ├── preload.ts          # 注入 window.electronAPI（api 命名空间 + webview）
│   ├── webview-inject.ts   # 网页视图工具栏注入脚本（@ts-nocheck，纯字符串生成器）
│   └── webview-preload.ts  # 网页视图 preload（选择器/元素拾取）
├── src/                    # React 前端
│   ├── App.tsx             # 根组件 + 启动设置向导（每次启动弹出，点完成关闭）
│   ├── api.ts              # API 客户端：isIPCMode 检测，IPC/HTTP 双通道统一 request<T>
│   ├── electron.d.ts       # window.electronAPI 全局类型声明（ElectronApi 接口）
│   ├── store.ts            # Zustand 状态管理
│   ├── roles.ts            # 内置角色定义
│   ├── pages/              # ChatPage：会话编排 + 流式收发
│   └── components/
│       ├── chat/           # InputArea / MessageBubble / MemoryRing / WebPreview
│       ├── workspace/      # EnvironmentPanel（文件树 + 网页工作区，停靠式左栏 w-72）
│       ├── settings/       # SettingsPanel（Model/Role/Memory/Skill Tab，停靠式右栏 w-[300px]）
│       ├── FileTree.tsx
│       └── FileEditor.tsx
├── backend/                # Node.js 后端（全部 TypeScript，tsc in-place 编译）
│   ├── tsconfig.json       # 后端 TS 编译配置（include backend/**/*.ts，含 vendor/cbor/）
│   ├── daemon.ts           # 统一入口：--pipe / --port 分发到传输层
│   ├── protocol.ts         # 协议 v2 帧编解码 + CBOR + 消息工厂
│   ├── router.ts           # 共享 dispatcher（21 个非流式路由，pipe/http 共用）
│   ├── chat.ts             # streamChat 流式核心（上下文解析 + 工具调用 + 记忆）
│   ├── paths.ts            # 项目路径解析（向上查 package.json 定位根，解析 skills/ 目录）
│   ├── transports/
│   │   ├── pipe.ts         # named pipe + CBOR（Electron 模式）
│   │   └── http.ts         # http.Server + JSON + SSE（standalone 模式）
│   ├── models/
│   │   ├── llm.ts          # LLM 工厂（OpenAI/Anthropic 流式）+ undici 全局 Dispatcher
│   │   ├── providers.ts    # 62 个提供商配置
│   │   └── usage.ts        # Token 用量统计
│   ├── skills/manager.ts   # 技能加载（YAML frontmatter + markdown）+ 触发匹配
│   ├── tools/workspace.ts  # 工作区工具（路径校验防越界）
│   ├── store/
│   │   ├── io.ts           # 原子 JSON 读写（临时文件 + rename）
│   │   ├── config.ts       # 配置存储 + 字段级合并（models 按 id upsert）
│   │   └── memory.ts       # 会话记忆 + 摘要压缩
│   ├── test.ts             # 后端冒烟测试脚本
│   └── vendor/cbor/        # CBOR 编解码（pi 项目严格 RFC 8949 子集，MIT，零依赖）
│       ├── encoder.ts
│       ├── decoder.ts
│       ├── options.ts
│       └── LICENSE
├── dist/                   # 编译产物（gitignore）：dist/backend/ + dist/electron/（tsc -b，含 .js + .d.ts）+ index.html + assets/（vite build）
├── resources/              # 应用资源（icon.png 应用图标，BrowserWindow icon 引用）
├── skills/                 # 用户技能目录（每个子目录含 SKILL.md）
├── eslint.config.mjs       # ESLint 9 flat config
├── .prettierrc.json        # Prettier 配置（单引号、无分号、2 空格、行宽 100）
├── tsconfig.json           # 前端 TS 配置（lib ES2022，include src）
├── package.json            # 脚本：dev / dev:electron / build:backend / build:electron / start-backend / build / lint / format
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
- **提交规范**：Conventional Commits（`feat:` / `fix:` / `docs:` / `refactor:` 等）
- **后续计划**：
  - `@` 提及补全（文件路径 / 技能名）
  - Webview 拖拽调整大小
  - 文件编辑器语法高亮
  - 多会话管理（重命名、删除、导出）
  - 技能市场与插件体系
  - 代理环境变量透传（`HTTP_PROXY` → undici Dispatcher）
