# MOE Agent 循环重构计划（方向 A + B + C + 护栏）

> 目标：把 MOE 从「单文件内联 chat.ts」升级为镜像 pi 参考架构的**请求级 AgentSession + 贯穿 AbortSignal + 事件消费侧落盘 + 单文件单工具系统**。
>
> 本版相对 v1 新增：**护栏（maxIterations 兜底 / 截断保护 / usage 真实采集 / schema 校验 / 写队列）** 与 **内置工具拆分为一个工具一个文件**。

## 0. 目标

1. **方向 A（取消真实生效）**：`AbortSignal` 从传输层贯穿 loop → `prepareToolCall` → `executePreparedToolCall` → 工具 `execute(toolCallId, args, signal)`，每一步查 `signal.aborted`；取消后事件流**以 `aborted`/`error` stopReason 正常结束**，`handleRunFailure` 生成一条 abort 消息（对齐 pi agent-loop.ts）。
2. **方向 B（去模块单例）**：删除 `workspace.ts` 的 `_workspaceRoot` 全局单例；每个 `AgentSession` 独有 `WorkspaceEnv(cwd)`，工具通过 `bind` 注入 env；核心 fs 全走注入的 env（含越界防护、signal）。
3. **方向 C（事件消费侧落盘）**：会话写入移出 `chat.ts` 末尾整存，改为 `handleAgentEvent` 每条 assistant 消息（含中间轮）独立记录、独立 usage；中间推理文本合法保留。
4. **护栏（原缺口补全）**：
   - `maxIterations` 可配置（默认 20），替换 `for iteration<10` 硬编码，防无限循环
   - `stopReason='length'` 时工具**全部标记失败不执行**（截断保护，对应 pi failToolCallsFromTruncatedMessage）
   - **usage 真实采集**（OpenAI `stream_options.include_usage` / Anthropic `message_delta.usage`），失败回退现有估算
   - 工具参数 **schema 校验**（缺失/类型错误 → 立即失败结果，不再落 `{_raw}`）
   - 会话写入**队列**（turn 边界 flush，避免并发整写互相覆盖）

## 1. 现状差距（MOE ↔ pi 参考，已对源码核对）

| 关注点 | MOE 现状 | pi 参考 | 差距 |
|---|---|---|---|
| 循环 | `chat.ts:185` `for iteration<10` | `agent-loop.ts:155 runLoop` + stopReason | 无 stopReason / 无每轮决策点 abort 检查 |
| 取消 | `pipe.ts:88` `cancelled` 标志仅停发送 | `signal: AbortSignal` 贯穿 | 后台仍执行、无真实 fetch abort |
| 工具上下文 | `workspace.ts:6` 模块级 `_workspaceRoot` | `agent-harness.ts bindToolContext` | 并发串扰 |
| 工具形态 | `workspace.ts:128` 5 工具 + `executeToolCall`（workspace.ts:194）同步 | `tools/*.ts` 一工具一文件 + `ExecutionEnv` | 单文件、同步、无 signal、无 onUpdate |
| 工具参数 | 解析失败落 `_raw`，无校验 | `validateToolArguments` | 需加 schema 校验 |
| 记忆写入 | `chat.ts:227` 结束一次性整存 | `handleAgentEvent → appendMessage` | 需移事件侧、独立记录 |
| 用量 | `chat.ts:237` 整体长度估算 | 每条 assistant 消息独立 usage（真实值） | 需按消息级 + 真实采集 |
| 失败收尾 | 前端 catch 兜底 | `emitRunFailure` 生成 stopReason 消息 | 协议无 stopReason |

## 1. 目标架构

```
backend/
  chat.ts                  # 薄入口：组装 harness + runAgentLoop，AgentEvent→ChatEvent
  agent/
    types.ts               # StopReason / ChatEvent / AgentEvent / ToolExec / AgentSession
    llm-stream.ts          # streamOneTurn：astream+signal+usage+stopReason → 单轮结果
    loop.ts                # runAgentLoop：内层工具轮 + 护栏（maxIterations/截断/abort）
    harness.ts             # AgentSession + handleAgentEvent + handleRunFailure（组装会话/落盘）
    session.ts             # 内存消息态 + appendAssistant + 写队列（消费 store/memory 原子写）
  tools/                   # ★ 只放内置工具（一个文件一个工具）
    index.ts               # createWorkspaceTools(env): Tool[] 组装/注册
    tool.ts                # ToolDef 契约 + createTool 工厂
    workspace.ts           # WorkspaceEnv（fs 注入 + cwd 越界 + signal）—— 无单例
    read-file.ts           # read_file
    write-file.ts          # write_file
    edit-file.ts           # edit_file
    list-files.ts          # list_files（含 glob 遍历）
    grep.ts                # grep
├── models/llm.ts          # astream(messages, tools, signal) + usage/stopReason 采集
├── transports/pipe.ts     # 每流 AbortController + stream:cancel → abort
├── transports/http.ts     # /api/chat req.on('close') → abort
└── store/memory.ts        # appendMessagesAtomic（队列 flush 语义，保留 1MB 裁剪）
```

### 2.1 内置工具系统（一个工具一个文件）

`backend/tools/` 只放内置工具。每个工具文件：

```ts
// read-file.ts —— 一个文件一个工具
import type { WorkspaceEnv } from './workspace'
import type { ToolDef } from './tool'

export function createReadFile(ws: WorkspaceEnv): ToolDef {
  return {
    name: 'read_file',
    description: 'Read a file from the workspace. path is relative to workspace root.',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string', description: 'Relative path to the file' } },
      required: ['path'],
    },
    execute: async (args, signal) => {
      if (signal?.aborted) throw new Error('aborted')
      return ws.readText(args.path)          // 越界防护在 ws 内部 resolve
    },
  }
}
```

复用关系：

| 职责（现状） | 落点 |
|---|---|
| 越界防护 `_resolve`（workspace.ts:18） | `tools/workspace.ts` `WorkspaceEnv.resolve()` |
| glob 递归 `_rglob`/`_matchGlob` | 迁 `list-files.ts` / `grep.ts`（可共享 `_walk`） |
| 执行分发 `executeToolCall`（workspace.ts:194） | 删除，由 `prepareToolCall→execute` 承担 |
| 工具注入系统提示词（chat.ts:138-144） | `index.ts` 提供描述拼接 helper |

依赖契约 `ToolDef`：

```ts
interface ToolDef {
  name: string
  description: string
  parameters: Record<string, unknown>   // JSON Schema，供模型 tools 字段
  execute: (args: any, signal?: AbortSignal) => Promise<string>   // 可异步、可取消
}
```

### 事件模型（终状态）

```
AgentEvent =
  | { type: 'message';     message: { role, content, tool_calls?, usage?, stop_reason? } }
  | { type: 'tool_start';  toolCallId, name, args }
  | { type: 'tool_end';    toolCallId, name, result, ok }
  | { type: 'turn_end';    message, toolResults }
  | { type: 'agent_end';   messages }
辅助消息 → emitter → session.append → store.appendMessageAtomic（写队列）
```

### 3. 关键实现要点

#### 3.1 A — AbortSignal 全程贯穿

- `runLoop(context, config, signal, emit)`：每轮、每个决策点查 `signal.aborted`，命中立即 `stopReason:'aborted'` 结束。
- `prepareToolCall(…, signal)`：`if (signal?.aborted) → { error: 'Operation aborted' }`（等价 pi agent-loop.ts:644）。
- `executePreparedToolCall(prep, signal)`：调 `tool.execute(args, signal)`。
- 工具循环透传 `signal`（`execute(toolCallId, args, signal)`）。
- `llm-stream` 把 signal 挂进 `fetch`；捕获 `AbortError` → `stopReason:'aborted'`，不 throw 出 loop。
- 传输层：`pipe` 每流一个 `AbortController`，`stream:cancel → abort()`；socket close → abort。`http` `req.on('close') → abort()`。
- 取消后不静默：SSE 最后一条为 `{type:'done', stopReason:'aborted'}`；IPC 同样。

#### 3.2 B — WorkspaceEnv + bind（去单例）

```ts
// tools/workspace.ts
class WorkspaceEnv {
  constructor(readonly cwd: string) {}          // path.resolve(cwd)，mkdir if missing
  resolve(rel: string): string                  // 越界防护：前缀校验
  readText / writeText / editText / list / grep // 全部走 resolve，可传 signal
}
// tools/index.ts
function bindTool(env: WorkspaceEnv, create: (ws) => ToolDef): ToolDef   // 注入 ws
function createWorkspaceTools(env: WorkspaceEnv): ToolDef[]
```

- `harness.ts` 每会话 `new AgentSession({ cwd, tools })`，`createContext` 时 `tools.map(create → bind(env))`。
- 删除 `workspace.ts` 的 `_workspaceRoot`/`setWorkspace`/`executeToolCall`。

#### 3.3 C — 事件消费侧逐条落盘

- `harness.handleAgentEvent(event)`：
  - `message(assistant)` → `session.appendMessage({content, tool_calls, usage, stop_reason})`（独立记录）
  - `turn_end` → flush 写队列 → `store.appendMessageAtomic`
  - `agent_end` → flush + 完成
- 中间轮推理文本**保留**（独立记录，后续 compaction 接管）。
- 前端合并显示：同一 user 之后的多条 assistant 记录渲染为一条气泡（数据层独立）。
- `recordUsage(model, provider, usage)` 改为按消息级真实 usage，删除 `chat.ts:238` 单次估算。

#### 3.4 护栏（本版新增）

1. **maxIterations**：`config.max_iterations ?? 20`，循环 `iteration < max`；可在配置/对话传参覆盖。
2. **截断保护**：`llm-stream` 采集 `finish_reason`（OpenAI）/ `stop_reason`（Anthropic）；`stopReason==='length' && tool_calls.length>0` → 全部 failToolCall（消息注明截断，请重发），**不执行**。
3. **usage 真实采集**：
   - OpenAI：请求加 `stream_options:{ include_usage: true }`，读取流尾 `usage` 字段
   - Anthropic：`message_delta` 事件携带 `usage`，或 `message_stop` 回顾
   - 未采到 → 回退估算（`assistantReply/2`）
4. **schema 校验**：`prepareToolCall` 依据 `parameters` 校验 required/类型，失败 → `Error`。
5. **写队列**：session 内 pending write 列表，turn_end / agent_end flush，避免并发整写覆盖同 session。

### 4. 实施步骤

#### Phase 1 — 工具系统 ⇒ 一工具一文件（独立可回归）

1. `tools/tool.ts` 定义 `ToolDef` 契约 + `tools/index.ts` 组装。
2. `tools/workspace.ts` 重写为 `WorkspaceEnv`（去单例，抽出 `resolve`）。
3. 拆分 `read-file / write-file / edit-file / list-files / grep` 五个文件，每个只导 `createXxx(ws)`。
4. `chat.ts` 同步改 `createWorkspaceTools(env)`；删除 `executeToolCall` 引用。
5. 回归基线：`backend/test.ts` 用例改为新 API；tsc / lint / format 全绿。

#### Phase 2 · 事件/协议层：stopReason + abort 贯穿

6. `agent/types.ts`：`StopReason = 'completed'|'aborted'|'error'|'length'`；AgentEvent 定稿；ChatEvent.done 加 stopReason。
7. `models/llm.ts`：`astream(messages, tools, signal)`；`stream_options/include_usage`（OpenAI）与 `message_delta.usage`（Anthropic）；读取 finish_reason；`AbortError` 归一。
8. 传输层：`pipe.ts` 每流 `AbortController`，`stream:cancel → abort()`；socket close → abort；`http.ts /api/chat` 增加 `req.on('close') → abort()`。
9. 新增 `agent/llm-stream.ts`：单轮流式 → `{ content, tool_calls, usage, stopReason }`。
10. `chat.ts` 改为薄入口 → `runAgentLoop`，用事件映射 ChatEvent（done 带 stopReason），删除整存/估算。

#### Phase 3 · loop 重构 + 护栏（AgentLoop）

11. `agent/loop.ts`：
    - `while (iteration < maxIterations)`（可配，默认 20）
    - 每轮：`llm-stream` → 若 `stopReason==='length'` 且含 tool_calls → 全部 failToolCall 不执行
    - 有 tool_calls → `prepareToolCall(signal)`（schema 校验+abort）→ `executePreparedToolCall(args, signal)` → tool_end 事件 → 结果回投 messages → 继续
    - 无 tool_calls → turn_end → 检查 shouldStop → agent_end
    - abort 路径：turn_end + agent_end，stopReason='aborted'
12. `harness.ts`：`handleAgentEvent` + `handleRunFailure`（error/abort → 生成 `[系统]` assistant 消息，stop_reason 对应，usage=0，写入 + 事件）。
13. 结束：普通 done / aborted / maxIterations 到达均正常下发。

#### Phase 4 · session 上下文去单例（B）【若尚未并入】

14. `agent/session.ts`：`AgentSession` 持有 `cwd/tools/env`，`createContext` 注入。
15. `harness.createSession(config.workspace)`：每会话独立 env。
16. 并发冒烟：两个 workspace 各发消息，工具均落各自 cwd，越界防护独立。

#### Phase 5 · 事件侧落盘（C）+ 写队列

17. `agent/session.ts` + `store/memory.ts`：`appendMessage`（独立记录、独立 usage、原子写 + 裁剪）。
18. `handleAgentEvent` 接线；`GET /api/messages` 返回新结构（前端组装兼容）；删除 `chat.ts`:227-245 整存/估算。
19. 验证：1 条含 3 个工具调用的消息 → `sessions/<id>.json` 出现多条独立 assistant（含中间轮），各带 usage/stop_reason；刷新回放一致。

#### Phase 6 · 前端消费 + 协议

20. `src/api.ts` `ChatStreamEvent.done` 加 `stopReason`。
21. `ChatPage.tsx`：done 后按 stopReason 分支（aborted→*已停止*、error→错误、length→截断）。保留空闲超时与停止按钮（走 `controller.abort()`）。
22. IPC/HTTP 两端透传 stopReason; README §5.3/§6 更新。

### 5. 验证与回归

- 基线三项全绿：`npx tsc --noEmit -p tsconfig.json` / `-p backend/tsconfig.json` / `-p electron/tsconfig.json`；`npm run lint`；`npm run format:check`。
- 行为验证：
  - **取消**：LLM 中途发 `stream cancel` → 收 `{done,stopReason:'aborted'}`，llm fetch 已断，无后台工具继续执行。
  - **截断**：返回 length + tool_calls → 全部标记失败不执行，模型重发。
  - **永久**：两个 session 不同 cwd，各自 read_file 落各自。
  - **记忆**：3 工具一条消息 → sessions 文件出现多条独立 assistant，各带 usage/stop_reason。
  - **上限**：`max_iterations=1` → 单轮即 `agent_end`。
  - **旧会话**：已有 `sessions/<id>.json` 正常回显（兼容合并读取）。

### 6. 决策点 / 风险

- **目录位置**：内置工具放 `backend/tools/`（替换现有 `workspace.ts` 位置），不强塞 `backend/agent/tools/`。
- **工具名**：保持 `read_file` 等蛇形原名（模型/前端已引用），文件名 kebab（`read-file.ts`）。
- **工具契约**：v1 用简化 `ToolDef {name,description,parameters,execute(args,signal)}`；后续如需 onUpdate/executionMode 再升级事件序列。
- **usage 真实采集依赖 provider**：OpenAI/Anthropic 未兼容时自动回退估算，不阻塞主流程。
- **写入原子性/性能**：`appendMessage` 事件重写整份 JSON（量小可接受）；后期换 JSONL（pi `jsonl-store.ts` 参考）。
- **前端合并显示**：中间轮独立记录默认合并一条气泡，Phase 6 联调确认。
- **HTTP 掉线取消**：依赖 `req.on('close')` 时机，Windows 实测一次。
- **旧 usage 键兼容**：新结构 `{ prompt, completion, total }`，聚合仅累加新字段，旧文件缺字段忽略。

## 执行顺序建议

```
Phase 1 (工具系统拆析) → Phase 2 (协议/取消) → Phase 3 (loop+护栏) → Phase 5 (落盘) → Phase 6 (前端)
其中阶段 4（session 上下文）建议与 Phase 1 的 tools/env 一起做完（去单例一次到位）。
```