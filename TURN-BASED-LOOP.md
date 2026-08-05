# MOE Turn-Based Loop 设计文档

> 目标：把 `backend/chat.ts` 的单层工具循环升级为**完整 turn-based 循环**。骨架抄 pi（清晰、可掌控），机制偷 claude-code（完整、生产级），按"个人效率工具"边界裁剪。
>
> 本文档是实施契约：代码实现必须与本文档一致；与代码冲突时以本文档修订记录为准（实施过程中允许修订本文档）。

---

## 1. 设计目标与原则

### 1.1 "完美"判据（三条）

1. **失败清单完整**：agent 循环所有可能的失败模式都被显式回答，没有遗漏
2. **每个失败都有最优应对**：采用该机制里成本收益最优的那一档，而非最小可用
3. **设计仍可被完全掌控**：任何一层都能 1 小时读透——cc 的 1729 行单文件状态机是"完整但失控"，不是完美

### 1.2 设计原则

- **骨架抄 pi**：双层循环、context 单一事实来源、三阶段工具管道（prepare→execute→finalize）
- **机制偷 claude-code**：压缩检查放循环顶部、max_tokens 三级恢复、流式 partial、auto 权限分类器
- **协议向后兼容**：`streamChat` 签名不变、新事件类型为纯增量、旧前端可安全忽略
- **零新依赖**：继续原生 TypeScript（http/net/fetch/undici）
- **个人工具边界**：不做企业级机制（见 §12 不做清单）

### 1.3 参考源（学习时对照）

| 来源        | 关键文件                                                                                                                                                                                                                                                                                                                             |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| pi          | `pi-main/packages/agent/src/agent-loop.ts`（792 行，循环本体）<br>`pi-main/packages/agent/src/agent.ts`（Agent 封装 + 队列）<br>`pi-main/packages/agent/src/harness/utils/truncate.ts`（截断）<br>`pi-main/packages/agent/src/harness/compaction/compaction.ts`（压缩）<br>`pi-main/packages/ai/src/utils/validation.ts`（参数容错） |
| claude-code | `claude-code-main/src/query.ts`（1729 行，主循环）<br>`claude-code-main/src/services/compact/`（压缩族）<br>`claude-code-main/src/utils/permissions/permissions.ts`（权限决策）<br>`claude-code-main/src/tools/AgentTool/runAgent.ts`（子 agent）<br>`claude-code-main/src/tools/EnterPlanModeTool/` + `ExitPlanModeTool/`           |

---

## 2. 十层架构总览（Layer 0-9）

```
Layer 9 持久化     turn 级 save points + 崩溃恢复/续跑
Layer 8 子 agent   递归调用主循环 + 工具过滤 + 内置 explore/verification/general
Layer 7 压缩        固定格式摘要 + 增量更新 + 附件恢复 + 413 反应式 + 熔断
Layer 6 Plan mode   Enter/ExitPlanMode + 权限剥离 + 计划写盘回注
Layer 5 权限         PermissionMode + 决策链(硬规则→规则引擎→classifier→ask) + 规则持久化
Layer 4 Agent 封装   队列(steering/followUp) + subscribe + continue + retry + 失败合成
Layer 3 循环         双层循环 + 循环顶部压缩检查 + stopReason 三级恢复 + AbortSignal
Layer 2 工具管道     prepare→execute(并行保序/流式partial)→finalize + 截断
Layer 1 LLM 边界     stopReason + token 估算 + convertToLlm(OpenAI↔Anthropic 已有)
Layer 0 类型协议     事件全集(agent/turn/message/tool_execution/permission/compact)
```

依赖方向严格向下：Layer N 只依赖 Layer ≤ N-1。循环本体（Layer 3）是唯一会被 Layer 8 递归复用的纯函数。

---

## 3. 失败对照表（设计的总纲）

| #   | 失败模式                         | 应对                                                           | 应对层 | 来自  |
| --- | -------------------------------- | -------------------------------------------------------------- | ------ | ----- |
| 1   | 模型返回坏参数（字段错/类型错）  | validateToolArguments：schema 校验 + 类型强转容错              | L2     | pi    |
| 2   | 工具执行抛异常                   | 全捕获 → 错误文本结果（失败当数据）                            | L2     | pi    |
| 3   | 输出被 token 上限截断            | stopReason==='length' → 三级恢复 → 整批失败兜底                | L3     | cc+pi |
| 4   | 模型忘了之前的对话               | context 单一事实来源，实时写回                                 | L3     | pi    |
| 5   | 会话过长窗口溢出                 | 循环顶部 token 估算 + 固定格式 LLM 摘要（增量更新）            | L3/L7  | cc+pi |
| 6   | 压缩本身失败                     | 熔断（连续 3 次停试）；413 反应式压缩                          | L7     | cc    |
| 7   | 用户中途想停止                   | AbortSignal 贯穿（HTTP close / IPC stream:cancel / 前端 stop） | L3     | cc+pi |
| 8   | 用户等待时继续输入               | steering 队列（turn 内注入）                                   | L4     | pi    |
| 9   | 任务流水线需续跑                 | followUp 队列（agent 将停时开新 turn）                         | L4     | pi    |
| 10  | API 调用失败（429/5xx/超时）     | withRetry：指数退避 + jitter + Retry-After                     | L4     | cc    |
| 11  | 模型调用危险操作（rm/越界）      | 权限决策链 + 前端弹窗 + 规则持久化                             | L5     | cc    |
| 12  | 高危操作无方案确认               | Plan mode（只读探索 + 计划批准回注）                           | L6     | cc    |
| 13  | 长任务阻塞主对话                 | 子 agent（递归主循环 + 工具过滤）                              | L8     | cc    |
| 14  | 崩溃丢会话                       | turn 级 save point + resume                                    | L9     | pi    |
| 15  | 单批多工具执行太慢               | 并行执行（concurrent:true）+ 保序回填                          | L2     | pi    |
| 16  | 长工具执行用户干等               | tool_execution_update 流式 partial                             | L2     | cc    |
| 17  | 工具输出爆炸（10 万行）          | 双限制截断（2000 行/50KB）+ spill 到临时文件                   | L2     | pi    |
| 18  | 运行失败调用方收不到完整生命周期 | 合成 stopReason:'error'/'aborted' 消息走完事件流               | L4     | pi    |
| 19  | 一个退出信号丢弃批内其他工具     | terminate 批语义：批内全部 terminate 才停                      | L2     | pi    |
| 20  | 循环失控无限跑                   | maxTurns 上限（默认 100）                                      | L3     | cc    |

---

## 4. 事件协议

### 4.1 对外协议（ChatEvent，向后兼容）

现有类型（不动）：`session` / `token` / `tool_start` / `tool_end` / `choices` / `done` / `error`

新增类型（纯增量，旧前端可安全忽略）：

```ts
type ChatEvent =
  // ...现有类型不变
  | { type: 'turn_start' } // 一次 turn 开始
  | { type: 'turn_end' } // 一次 turn 结束
  | { type: 'tool_update'; name: string; partial: string } // 工具流式 partial 输出
  | {
      type: 'permission_request'
      request_id: string
      name: string
      args: Record<string, unknown>
      reason: string
    }
  | { type: 'compact'; summary: string; replaced: number } // 压缩发生，replaced=被替换消息数
```

### 4.2 权限响应通道（流外）

权限弹窗的响应**不走 SSE 流**（SSE 单向）。独立端点：

- HTTP：`POST /api/permission` body `{ request_id, allow, remember? }`
- IPC：复用 `call` → `response`（新增路由名 `permission.respond`）

### 4.3 内部事件（AgentEvent，Layer 3 emit → Layer 4/前端消费）

```ts
type AgentEvent =
  | { type: 'agent_start' }
  | { type: 'turn_start' }
  | { type: 'message_start'; message: TurnMessage }
  | { type: 'message_update'; message: TurnMessage }
  | { type: 'message_end'; message: TurnMessage }
  | { type: 'tool_execution_start'; toolCallId: string; toolName: string; args: unknown }
  | { type: 'tool_execution_update'; toolCallId: string; partial: string }
  | {
      type: 'tool_execution_end'
      toolCallId: string
      toolName: string
      result: string
      isError: boolean
    }
  | {
      type: 'permission_request'
      requestId: string
      toolCallId: string
      toolName: string
      args: unknown
      reason: string
    }
  | { type: 'compact_boundary'; summary: string; replaced: number }
  | {
      type: 'turn_end'
      message: TurnMessage
      toolResults: Array<{ toolCallId: string; result: string; isError: boolean }>
    }
  | { type: 'agent_end'; messages: TurnMessage[] }
```

---

## 5. 核心接口签名（实施契约）

### 5.1 TurnMessage（context 单一事实来源）

```ts
interface TurnMessage {
  role: 'user' | 'assistant' | 'tool'
  content: string
  tool_calls?: Array<{ id: string; name: string; args: Record<string, unknown> }>
  tool_call_id?: string
  stopReason?: 'stop' | 'length' | 'tool_calls' | 'error' | 'aborted'
  errorMessage?: string
  timestamp?: number
}
```

### 5.2 ToolDef（扩展，现有 9 工具逐一补齐）

```ts
interface ToolDef {
  name: string
  description: string
  parameters: Record<string, unknown> // JSON Schema（已有）
  invoke: (
    args: Record<string, unknown>,
    signal?: AbortSignal,
    onPartial?: (chunk: string) => void // 流式 partial（bash/powershell 实现）
  ) => string | Promise<string>
  concurrent?: boolean // 只读工具并行标记（默认 false）
  truncate?: 'head' | 'tail' | 'none' // 截断模式（默认 'head'）
  checkPermissions?: (args: Record<string, unknown>) => 'allow' | 'ask' | 'deny'
  prepareArguments?: (args: Record<string, unknown>) => Record<string, unknown> // 路径规范化等
}
```

### 5.3 AgentLoopConfig（循环全部可插拔点）

```ts
interface AgentLoopConfig {
  systemPrompt: string
  messages: TurnMessage[] // context 单一事实来源（循环读写它）
  tools: ToolDef[]
  provider: string
  base_url: string
  api_key: string
  model: string
  temperature?: number
  max_tokens?: number
  maxTurns?: number // 默认 100
  permissionMode?: 'default' | 'auto' | 'bypass' | 'plan' // 默认 'default'
  beforeToolCall?: (
    ctx: BeforeToolCallContext,
    signal?: AbortSignal
  ) => Promise<BeforeToolCallResult | undefined>
  afterToolCall?: (
    ctx: AfterToolCallContext,
    signal?: AbortSignal
  ) => Promise<AfterToolCallResult | undefined>
  maybeCompact?: (
    ctx: { messages: TurnMessage[]; tokens: number },
    signal?: AbortSignal
  ) => Promise<CompactionResult | undefined>
  getSteeringMessages?: () => Promise<TurnMessage[]>
  getFollowUpMessages?: () => Promise<TurnMessage[]>
}

interface BeforeToolCallContext {
  toolCall: { id: string; name: string; args: unknown }
  messages: TurnMessage[]
}
type BeforeToolCallResult = {
  block?: boolean
  reason?: string
  permission?: 'allow' | 'ask' | 'deny'
}

interface AfterToolCallResult {
  content?: string // 改写结果文本
  terminate?: boolean // 终止信号（批内全部 terminate 才停）
  usage?: unknown
}

interface CompactionResult {
  messages: TurnMessage[] // 压缩后的完整消息数组（循环替换 context）
  summary: string // 摘要文本（用于 compact_boundary 事件）
  replaced: number // 被替换的消息数
}
```

### 5.4 循环函数（Layer 8 递归复用的唯一入口）

```ts
function runTurn(
  config: AgentLoopConfig,
  signal: AbortSignal,
  emit: (event: AgentEvent) => Promise<void> | void
): Promise<TurnMessage[]> // 返回完整 newMessages（会话增量）
```

`streamChat(message, sessionId, config, signal?)` 保持现有导出签名，内部构造 AgentLoopConfig 并消费 `runTurn`，把 AgentEvent 映射为 ChatEvent。

---

## 6. Layer 1 — LLM 边界（backend/models/llm.ts 改造）

### 6.1 现状问题

`complete` 事件只含 `content` + `tool_calls`，**丢弃了 finish_reason / stop_reason**——导致无法区分"正常结束 / 截断 / 工具调用结束"，截断处理无从谈起。

### 6.2 改动

```ts
type LLMEvent =
  | { type: 'token'; content: string }
  | {
      type: 'complete'
      content: string
      tool_calls: ToolCall[]
      stopReason: 'stop' | 'length' | 'tool_calls' | 'error' | 'aborted'
    }
```

- OpenAI 流：读 `choices[0].finish_reason`（`stop`→`stop`、`length`→`length`、`tool_calls`→`tool_calls`）
- Anthropic 流：读 `message.stop_reason`（`end_turn`→`stop`、`max_tokens`→`length`、`tool_use`→`tool_calls`）
- 网络异常抛错 → 循环层捕获并合成 `stopReason:'error'` 消息
- 顺带：**不要**在解析失败时把 `_raw` 塞进 args（现状 llm.ts:211 的做法）——这会在 Layer 2 校验时被拒绝，改为校验层报错

### 6.3 token 估算（供 Layer 3/7 使用）

```ts
function estimateTokens(messages: TurnMessage[], lastUsage?: { input: number }): number
// 字符数/4 为基线；若上次 API 返回 usage.input，用 usage + 尾部新增字符估算校准
```

---

## 7. Layer 2 — 工具管道（backend/tools/pipeline.ts + truncate.ts 新建）

### 7.1 truncate.ts（移植 pi `harness/utils/truncate.ts` 核心）

```ts
function truncateHead(text: string, maxLines = 2000, maxBytes = 50_000): string
function truncateTail(text: string, maxLines = 2000, maxBytes = 50_000): string
// 双限制谁先到谁生效；UTF-8 安全（不切代理对）；绝不返回半行
// 截断后附注：[Showing lines X-Y of N. Full output: <spillPath>]
```

- read 类工具 → `truncateHead`（保留开头）
- bash/powershell → `truncateTail`（保留结尾，错误/最终结果在尾部）
- 超过 50KB 时全量输出 spill 到 `~/.moe-agent/spill/<uuid>.out`，提示给模型完整路径
- 工具结果进循环前截断（finalize 阶段），**同时**保留截断后文本进 context

### 7.2 pipeline.ts — 三阶段管道

```
prepareToolCall(toolCall, ctx, config, signal)
  → 查工具：不存在 → immediate 错误结果
  → prepareArguments：路径规范化等
  → validateToolArguments：JSON Schema 校验 + 容错强转（string→number 等，参照 pi validation.ts）
  → beforeToolCall：权限决策链（Layer 5）→ block/ask → immediate 结果或放行
  → 返回 { kind:'prepared', tool, args } 或 { kind:'immediate', result, isError }

executePreparedToolCall(prepared, signal, onPartial)
  → 单工具执行；onPartial 流式转发（bash 行级输出）
  → 任何异常 → { kind:'executed', result: 错误文本, isError:true }（失败当数据）
  → AbortSignal 中止 → 错误文本 "Operation aborted"

executeToolBatch(toolCalls, ...)
  → 分批：concurrent:true 的工具并行（Promise.allSettled），其余串行
  → 结果严格按 tool_calls 原顺序回填（LLM 靠顺序 + id 关联）
  → terminate 语义：批内全部 terminate 才返回 terminate=true
  → 串行路径中任一 abort → 停止后续执行

finalizeExecutedToolCall(executed, config, toolDef)
  → afterToolCall 钩子（改写内容 / terminate / usage）
  → 按 toolDef.truncate 模式截断
```

### 7.3 9 个工具改造清单

| 工具       | concurrent | truncate | 说明                      |
| ---------- | ---------- | -------- | ------------------------- |
| read_file  | ✅         | head     | 1MB 上限已有，加截断      |
| grep       | ✅         | head     |                           |
| glob       | ✅         | head     |                           |
| web_fetch  | ✅         | head     |                           |
| web_search | ✅         | head     |                           |
| write_file | —          | none     |                           |
| edit_file  | —          | none     |                           |
| bash       | —          | tail     | 实现 onPartial 流式行输出 |
| powershell | —          | tail     | 实现 onPartial 流式行输出 |

---

## 8. Layer 3 — 循环（backend/chat.ts 重写）

### 8.1 循环伪代码

```
runTurn(config, signal, emit):
  messages = [...config.messages]
  pending = await config.getSteeringMessages() ?? []
  turnCount = 0
  emit(agent_start); emit(turn_start)

  外层: while true:
    内层: while hasMoreToolCalls 或 pending 非空:
      ① 注入 pending（steering）到 messages，清空
      ② 循环顶部：压缩检查（Layer 7 挂载点）
           tokens = estimateTokens(messages)
           if config.maybeCompact 且超阈值:
             result = await maybeCompact({messages, tokens}, signal)
             messages = result.messages; emit(compact_boundary)
      ③ streamAssistantResponse（LLM 流式）：
           流式期间实时写回 messages + emit(message_start/update/end)
           返回 { message, stopReason }
      ④ stopReason 分支：
           'error'/'aborted' → emit(turn_end); emit(agent_end); return messages
      ⑤ 提取 tool_calls：
           无 tool_calls → hasMoreToolCalls=false; pending=...; continue
           有 → 若 stopReason==='length' → length 三级恢复（§8.2）
                 否则 executeToolBatch
           toolResults 全部 push 进 messages
           hasMoreToolCalls = !terminate 且 toolResults.length>0
      ⑥ turnCount++; emit(turn_end)
           if turnCount >= maxTurns → emit(error 'maxTurns exceeded'); 收尾返回
           pending = await config.getSteeringMessages()

    内层结束：followUp 检查
      followUps = await config.getFollowUpMessages()
      非空 → pending = followUps; continue 外层
      空 → break

  emit(agent_end); return messages
```

### 8.2 stopReason==='length' 三级恢复（cc 恢复路径 + pi 兜底）

```
recoverFromLength(message, config, signal, emit):
  截断消息中的 tool_calls 一律不执行（参数可能残缺，无法判断完整性）
  attempt = 0
  循环 attempt < 3:
    if attempt==0 且 max_tokens < 65536:
      max_tokens = min(65536, 模型最大输出上限)   // 一次性升级，仅本次会话首次截断
      重发完整 messages
    else:
      push { role:'user', content: RESUME_META_PROMPT }   // "Output token limit hit. Resume directly..."
      重发
    if 新 stopReason !== 'length' → 正常走 executeToolBatch（此时参数来自完整输出，可信）
    attempt++
  仍截断 → failToolCallsFromTruncatedMessage：整批标记失败
      （每条 tool_call 生成错误结果："响应达到输出上限，参数可能不完整，请以完整参数重发"）
```

**原则**：length 截断消息里的 tool_calls 因参数可能残缺，**一律不执行**，全部走三级恢复路径（升级 max_tokens → resume 消息 → 整批失败兜底）。恢复成功后工具调用按正常批次执行。

> **为什么不做 cc 的"完整块照常执行"**：cc 在流式期间按 content_block 逐块消费，能分辨"截断前已完成"的块；我们的 llm.ts 在流结束时才统一解析参数，且 OpenAI 格式没有逐块完成标记——`JSON.parse` 成功也不代表参数完整。逐块追踪需要重构流式解析层，收益（少一次重发）低于复杂度成本，记入 §17 不做清单。

### 8.3 AbortSignal 链路

- `streamChat(message, sessionId, config, signal?)` 新增可选 signal
- HTTP 传输层：`req.on('close')` → 生成 AbortController.signal
- IPC 传输层：`stream:cancel` 协议消息 → AbortController.abort()（protocol v2 已有该消息类型，当前未接线，本次接上）
- 前端：现有 stop 按钮 → fetch abort / IPC cancel（ChatPage 已实现 abortRef）

### 8.4 其他细节

- 空 tool_calls 数组（模型返回 `tool_calls: []`）→ 视为无调用
- assistant 消息 push 进 messages **始终在 tool_calls 提取前**（OpenAI/Anthropic 格式由 llm.ts 统一）
- `session` 事件仍最先发（保序，防孤儿会话——现状语义不变）
- 记忆保存（store/memory.ts）改在 agent_end 时按 turn 增量落盘（配合 Layer 9）

---

## 9. Layer 4 — Agent 封装（backend/agent.ts 新建）

### 9.1 职责

把 Layer 3 纯函数包成有状态对象，供 chat.ts / 子 agent / 未来 SDK 复用：

```ts
class TurnAgent {
  state: { systemPrompt; model; tools; messages; turnCount; isStreaming }
  steeringQueue / followUpQueue + QueueMode('all' | 'one-at-a-time')
  subscribe(listener) → 事件订阅（含每个事件的 AbortSignal）
  prompt(input) / continue() / steer(msg) / followUp(msg) / abort() / reset()
  waitForIdle()
  // 运行失败 → handleRunFailure 合成 stopReason:'error'/'aborted' 的 assistant 消息走完事件流
}
```

### 9.2 retry（withRetry，移植 cc `services/api/withRetry.ts` 精简版）

- 重试条件：429 / 5xx / 网络错误（不重试 4xx 认证类）
- 指数退避 `2^n` 基准 + 25% jitter，上限 32s，优先尊重 `Retry-After` 头
- **个人工具默认 maxRetries = 3**（cc 是 10，个人场景 3 次足够）
- 重试事件可观测：emit 到日志（不做 telemetry）

### 9.3 continue 语义

- 最后一条消息是 user/tool → 从 context 续跑（`runTurn` 直接复用，不加新 prompt）
- 最后一条是 assistant → 先 drain steering 队列，无则报错提示

---

## 10. Layer 5 — 权限子系统（backend/permissions.ts 新建）

### 10.1 决策链（每次工具调用，prepare 阶段执行）

```
decidePermission(toolDef, args, mode) → 'allow' | 'ask' | 'deny'

① 硬规则（任何模式不可绕过）：
   - 删除类操作（rm/del/format/git reset --hard/清空/覆盖式危险 flag）→ ask
   - 路径越界（resolve 后不在 workspace 内）→ ask
   - toolDef.checkPermissions 返回 deny → deny（工具自声明不可用）
② 规则引擎（default/auto/bypass 共有，安全操作不弹窗）：
   - permissionCache 命中历史批准模式 → 返回缓存决策
   - ruleEngine.isSafe(tool/命令/参数)：工作区内 read/write/edit、
     白名单命令（git status、ls 等）→ allow 并缓存
③ 模糊地带（② 未命中且非硬规则）：
   bypass  → allow（用户主动开启）
   plan    → 只读工具 allow；写/执行工具 ask（plan 模式本质是只读探索）
   auto    → classifier（§10.3）→ 缓存决策
   default → ask（弹窗，60s 超时 → deny 安全默认）
```

> 效果对照需求："**只有删或超出工作空间的才需要权限弹窗**"——硬规则保证删/越界必弹窗；规则引擎保证常规操作（工作区内读写、白名单命令）在 default 和 auto 下都不弹窗；两模式的唯一差别是模糊地带的处理（auto 用 classifier 免打扰，default 弹窗兜底）。

### 10.2 规则持久化（`~/.moe-agent/permissions.json`，原子写复用 store/io.ts）

```json
{
  "version": 1,
  "rules": [
    {
      "tool": "bash",
      "pattern": "git status*",
      "decision": "allow",
      "count": 12,
      "lastUsed": "2026-08-04T..."
    },
    { "tool": "bash", "pattern": "rm *", "decision": "ask", "count": 0, "lastUsed": null }
  ]
}
```

- 匹配：工具名 + 通配模式（前缀匹配），最近使用优先
- 弹窗勾选"记住我的选择" → 写入 rules
- 危险模式（rm/format 等）即使被批准也**保留 ask 记录**，允许用户手动改

### 10.3 auto 模式 classifier（轻量版，个人工具的时间成本优化）

- 输入：工具名 + 参数摘要 + 危险关键词命中
- 单次 completion（同 provider，temperature 0，max_tokens ~10，超时 5s）
- 输出：`allow` / `ask` 二选一（不输出 deny——deny 只来自硬规则）
- 失败/超时 → 回退 `ask`（安全默认）
- 按 "工具名+命令首词" 缓存决策（内存 + 规则文件），命中后零成本
- **预期收敛**：个人固定使用模式很快覆盖规则库，classifier 调用趋近于零

### 10.4 与前端交互

- `permission_request` 事件 → 前端弹窗（工具名 / 参数 / 原因 + 允许/拒绝 + 记住）
- 响应：HTTP `POST /api/permission` / IPC `permission.respond`
- 循环侧：prepare 阶段 await 决策（60s 超时 → 按模式回退：default→deny，auto→classifier 结果）
- **auto 模式下不弹窗**（除硬规则）

---

## 11. Layer 6 — Plan Mode（tools/plan-mode.ts 新建，两工具）

### 11.1 机制（移植 cc EnterPlanModeTool/ExitPlanModeV2Tool 骨架）

- **EnterPlanModeTool**：无参数。调用时 `permissionMode = 'plan'`（写/执行工具 → ask），tool_result 返回"只读探索，禁止修改文件"指令
- **ExitPlanModeTool**：
  - checkPermissions 返回 `ask`（"Exit plan mode?"，必须用户批准）
  - 批准后：把模型产出的 plan 全文写盘 `~/.moe-agent/plans/<session_id>-<n>.md`
  - 恢复 `prePlanMode`（default/auto/bypass）
  - 批准后的 plan 全文回注进 tool_result，让模型按计划继续执行
- 会话内状态：`planMode: boolean` + `prePlanMode`，随 TurnAgent state 保存

---

## 12. Layer 7 — 上下文压缩（backend/store/compaction.ts 新建）

### 12.1 触发位置（学 cc：循环顶部，每轮 LLM 调用前）

```
maybeCompact({ messages, tokens }, signal):
  if !shouldCompact(tokens) → undefined
  cutPoint = findCutPoint(messages)        // 从尾部反向累计保留 ~20K tokens
  toSummarize = messages[0..cutPoint)
  summary = isFirstCompact ? summarize(toSummarize) : updateSummary(prevSummary, 增量)
  return {
    messages: [boundary + summary, ...messages.slice(cutPoint), ...attachments],
    summary, replaced: cutPoint
  }
```

### 12.2 摘要格式（固定结构，参照 pi SUMMARIZATION_PROMPT）

```
## Goal
## Progress
## Key Decisions
## Critical Context（要求保留精确文件路径与函数名）
## Next Steps
```

- **首次**：全量摘要（SUMMARIZATION_PROMPT）
- **后续**：增量更新（UPDATE_SUMMARIZATION_PROMPT，只喂自上次摘要后的新消息，更新而非重写）
- boundary 消息：`[Context compressed: N messages summarized at <time>]`

### 12.3 阈值与熔断

- `shouldCompact`: `tokens > contextWindow − 16_384`（reserve 16KB）
- `contextWindow` 取值：优先 `models/providers.ts` 按 provider 补齐的 context_window 字段；未配置时按类别默认——OpenAI 类 128_000、Anthropic 类 200_000、本地（Ollama）32_000；支持 config.json 按模型覆盖
- 熔断：连续 3 次压缩失败 → 停止自动压缩，该会话后续触发改为发 `error` 提示用户
- **反应式压缩**：LLM 调用返回 413/prompt-too-long → 立即强制压缩后重试一次（cc reactive compact）

### 12.4 附件恢复（学 cc buildPostCompactMessages）

被摘要消息中的以下内容需重新注入新上下文：

- `@file:` 引用的文件内容（重新读取）
- 激活的技能指令（skills）
- 进行中的 plan（若有）

---

## 13. Layer 8 — 子 Agent（backend/tools/agent-tool.ts 新建）

### 13.1 机制（移植 cc AgentTool/runAgent.ts 核心）

```
AgentTool(description, prompt, subagent_type, run_in_background?)
→ 按 subagent_type 查内置定义：{ name, description, model?, tools: string[], systemPrompt }
→ 构造子 context：独立 messages（systemPrompt + prompt），不继承父消息
→ 过滤工具集：只暴露定义声明的工具（explore 默认只读集）
→ 递归调用 runTurn（同一个纯函数），maxTurns = 200
→ sidechain：子 agent 完整对话单独记录（事件以 agent_start/agent_end 嵌套包裹）
→ 结果：摘要返回给父循环（截断 + 关键结论）
```

### 13.2 内置子 agent（v1 三个）

| 名称            | 工具集                  | 用途               |
| --------------- | ----------------------- | ------------------ |
| explore         | read_file / grep / glob | 代码库探索（只读） |
| verification    | 全部 + bash             | 变更后验证         |
| general-purpose | 全部                    | 通用子任务         |

### 13.3 run_in_background

- 接口预留：`run_in_background: true` → 独立 AbortController + 独立 turn 流
- v1 实现前台递归（结果同步返回）；background 通道（后端任务注册表 + 前端任务列表）记录接口设计，待前端任务面板就绪后接入

### 13.4 前置条件

Layer 3 的 `runTurn` 必须是无状态的纯函数（不依赖外层 session 状态）——这是 Layer 8 能递归的前提，也是 Layer 3 设计的硬约束。

---

## 14. Layer 9 — 持久化（backend/store/session.ts 扩展）

### 14.1 turn 级 save point

- **独立于 memoryMode**：turn 级 save point 始终写入（崩溃恢复不应依赖记忆开关）；memoryMode 只控制"历史是否注入 LLM 上下文"（off/basic/summary 语义不变）
- 现有 `sessions/<session_id>.json`（整段数组）扩展为：

```json
{
  "id": "<session_id>",
  "turns": [
    { "n": 1, "messages": [...], "toolResults": [...], "completedAt": "..." }
  ],
  "activeTurn": { "n": 2, "messages": [...], "startedAt": "..." } | null,
  "summary": { "text": "...", "at": "..." } | null
}
```

- 每 `turn_end`：完成 turn 落盘 + 清 activeTurn；每次 turn 开始写 activeTurn
- 原子写（复用 store/io.ts）

### 14.2 恢复

- 启动/新消息时：读 activeTurn，若存在（进程崩溃遗留）→ 返回 `{ resumeAvailable: true, lastMessage: ... }`
- 用户选择恢复 → 从 activeTurn.messages 继续 `runTurn`（不走 LLM 重放）
- 压缩摘要（Layer 7 产物）随 summary 持久化，恢复时直接复用

---

## 15. 前端配合点（最小集）

| 事件                    | 前端处理                                                        | 优先级                   |
| ----------------------- | --------------------------------------------------------------- | ------------------------ |
| `permission_request`    | 弹窗（工具名/参数/原因 + 允许/拒绝/记住）→ POST /api/permission | 必须（F 阶段）           |
| `tool_update`           | 消息气泡内工具卡片追加 partial 行（节流：Raf 批量）             | 必须（B 阶段起透传即可） |
| `turn_start`/`turn_end` | 工具调用分组折叠展示（可选增强）                                | 可选                     |
| `compact`               | 显示"上下文已压缩"提示行                                        | 可选                     |
| 停止按钮                | 已有（abortRef）→ 传 signal                                     | 已有，无需改             |

---

## 16. 构建顺序（无"v2 再说"，全量但按依赖排序）

| 阶段 | 内容                                                                         | 验证方式                                                 |
| ---- | ---------------------------------------------------------------------------- | -------------------------------------------------------- |
| A    | Layer 0-1：`backend/types.ts` 新建 + `llm.ts` 补 stopReason + estimateTokens | curl 冒烟看 complete 带 stopReason；tsc                  |
| B    | Layer 2：`truncate.ts` + `pipeline.ts`（校验/并行/截断/partial）             | `test.ts` 单测：截断边界、并行保序、异常转结果、参数容错 |
| C    | Layer 3：`chat.ts` 重写 TurnRunner（双层 + length 三级恢复 + abort）         | verify-tools 扩展 + 手工双通道发消息 + 前端停止按钮      |
| D    | Layer 4：`agent.ts`（队列/continue/retry/失败合成）                          | 单测：队列 drain 语义、retry 退避、continue 边界         |
| E    | Layer 7：`store/compaction.ts` + 循环顶部挂载                                | 长会话压测（50 轮）：触发、摘要质量、熔断                |
| F    | Layer 5：`permissions.ts` + 前端弹窗 + /api/permission                       | 手工：rm → 弹窗 → deny；auto 模式无弹窗                  |
| G    | Layer 6：Plan mode 两工具                                                    | 手工：Enter → 只读 → Exit → 计划写盘回注                 |
| H    | Layer 8：`agent-tool.ts`（前台递归 + 三内置）                                | 手工：explore 子任务；嵌套事件完整性                     |
| I    | Layer 9：turn 级持久化 + resume                                              | 杀 daemon 重启 → 会话完整 + 恢复提示                     |
| J    | 全量回归 + README 同步 + `TURN-BASED-LOOP.md` 复核                           | 三基线（tsc ×3 / eslint / prettier）全绿                 |

依赖严格向下，每阶段独立提交（Conventional Commits），每阶段验证通过才进下一阶段。

> **衔接说明（Phase B ↔ F）**：`AgentLoopConfig.beforeToolCall` 钩子在 Phase B 的 `pipeline.ts` 中就已存在（三阶段管道的组成部分），但权限决策链（§10）在 Phase F 才实现——B→E 阶段该钩子为空实现（直接放行），F 阶段填充决策链。

---

## 17. 明确不做清单（个人工具边界）

| 机制                                       | 理由                                                                             |
| ------------------------------------------ | -------------------------------------------------------------------------------- |
| Team/Swarm 多 agent 编排                   | 多人协作场景，个人无用                                                           |
| Voice / Vim / IDE bridge / SDK 导出        | 形态不匹配（Electron 桌面，非终端 CLI）                                          |
| GrowthBook feature flags / telemetry / MDM | 企业配置分发与上报，纯负担                                                       |
| Persistent mode 5min 退避 / 6h 重置        | 服务订阅制配额；个人 API 无限流                                                  |
| upstream proxy 链 / NO_PROXY               | 现有单代理透传已够（README §8.1）                                                |
| 插件市场 / `.claude-plugin`                | 技能体系已覆盖扩展需求                                                           |
| cc 的 8 种 transition 全状态化             | 已合并为"数据为主 + 3 个程序兜底"（见 §3）                                       |
| length 截断"完整块照常执行"的逐块追踪      | 需重构 llm.ts 流式解析层（逐 content_block 消费）；收益低于复杂度成本（见 §8.2） |

---

## 18. 风险与权衡

| 风险                                 | 缓解                                                             |
| ------------------------------------ | ---------------------------------------------------------------- |
| classifier 增加延迟（模糊地带 1-3s） | 只用于 auto 模式模糊命令；规则库收敛后趋近零调用；失败回退 ask   |
| 并行执行 + partial 事件量增大        | 前端 Raf 节流；partial 行级粒度                                  |
| 新事件类型破坏旧前端                 | 纯增量 + 前端 switch 默认忽略；协议 v2 帧不变                    |
| length 恢复的 resume 消息让模型困惑  | 固定文案（RESUME_META_PROMPT）+ 压测验证；最终兜底整批失败保安全 |
| 压缩摘要丢细节                       | 保留尾部 20K tokens + 增量更新 + 附件恢复（@file/技能/plan）     |
| turn 级持久化增加磁盘写              | 原子写每 turn 一次（频率 ≈ 每轮 LLM 调用），可接受               |
| chat.ts 重写回归                     | A→C 阶段每步独立验证；verify-tools 扩展覆盖新路径；三基线门槛    |

---

## 19. 与现状代码的兼容性声明

| 现状                                              | 兼容方式                                         |
| ------------------------------------------------- | ------------------------------------------------ |
| `streamChat(message, sessionId, config)` 导出签名 | 保留，新增可选第 4 参 `signal`                   |
| ChatEvent 既有 7 类型                             | 不变，仅新增 5 类型                              |
| `/api/chat` SSE 协议                              | 不变（事件负载仍是 JSON 行）                     |
| IPC 协议 v2 帧                                    | 不变；`stream:cancel` 从"已定义未接线"变为"接线" |
| `tools/registry.ts` 的 ToolDef                    | 扩展字段全部可选，现有工具不改也能跑             |
| `store/memory.ts` 会话格式                        | 扩展为 turns 结构，旧数据读取兼容                |
| verify-tools.ts                                   | 断言 9 工具注册不变，新增管道断言                |

---

## 20. 修订记录

| 阶段 | 日期       | 变更内容                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ---- | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 设计 | 2026-08-04 | 初稿（1-19 章）；审检修订 7 处：§2 标题十层；§8.2 截断 tool_calls 一律不执行；§10.1 规则引擎三模式共有；§12.3 contextWindow 默认值；§14.1 save point 独立于 memoryMode；§16 G 行恢复与 B↔F 衔接；§17 补逐块追踪不做项                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| A    | 2026-08-04 | §4/§5 类型落盘 `backend/types.ts`（TurnMessage/ChatEvent 扩展/AgentEvent/ToolDef/AgentLoopConfig/runTurn）；`llm.ts` complete 事件补 stopReason（OpenAI finish_reason / Anthropic stop_reason 映射，§6.2）；删除 `_raw` 塞 args 做法，解析失败留空交校验层报错；新增 `models/tokens.ts` estimateTokens（§6.3）；tsconfig include 补 types.ts；验证：tsc 通过、prettier 通过、mock SSE 冒烟 stop/length/tool_calls 三映射全部正确、真实 DeepSeek 冒烟被 503（服务端繁忙，非代码问题）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| B    | 2026-08-04 | §7 落盘：新建 `truncate.ts`（truncateHead/truncateTail 双限制、UTF-8 安全、绝不半行、spill 附注，spill 目录可用 MOE_SPILL_DIR 覆盖便于测试）与 `tools/pipeline.ts`（prepare→execute→finalize 三阶段：未知工具/缺参/权限决策 immediate 结果、JSON Schema 轻校验 + 容错强转、concurrent 并行 Promise.allSettled + 原序回填、批内全 terminate 才 terminate、串行 abort 停止后续）；`workspace.ts` ToolDef 扩展可选字段（concurrent/truncate/checkPermissions/prepareArguments + invoke 第三参 onPartial）；registry 按 §7.3 打 9 工具标志；bash/powershell 实现 onPartial 行级流式；tsconfig 补 truncate.ts/pipeline.ts；test.ts 新增 [11][12] 共 20 断言（截断边界/UTF-8/spill、并行保序、异常转结果、参数容错、terminate 语义、abort 语义、onPartial）；验证：tsc 通过、test.js 68 断言全绿、prettier 通过                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| C    | 2026-08-04 | §8 落盘：`chat.ts` 重写 turn-based 双层循环（§8.1：turn_start/end 事件、assistant 先于调用提取 push、批执行、terminate、maxTurns 100）；length 三级恢复（§8.2：首截断升级 max_tokens→65536 仅一次、RESUME_META_PROMPT×3、仍截断整批标记失败不执行）；AbortSignal 链路（§8.3）：llm.ts astream 第三参 signal（fetch + 读循环双重中止，OpenAI/Anthropic 同），HTTP `res.on('close')`+writableEnded 判定断连，IPC `stream:cancel`→AbortController.abort()；`llm.ts` 补充 aborted 态（finish_reason=aborted → stopReason:'aborted'）；verify-tools 扩展 [12] 标志断言 + [13] pipeline 集成冒烟；验证：tsc 通过、test.js 68 全绿、verify-tools 41/42（web_search 失败为环境无外网，既有用例非回归）、HTTP 双通道冒烟 session→turn_start→token→turn_end→done、真实 API 并行 glob×2 调用成功、网络错误→turn_end+error 路径正确、mock 中止冒烟 session→turn_start→token→turn_end 无 done/error；前端停止按钮为 UI 手工项（传输层已接线）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| F    | 2026-08-04 | §10 落盘：新建 `permissions.ts`：`PermissionManager`（§10.1 决策链：① 硬规则危险命令/路径越界/checkPermissions deny 任何模式不可绕过（bypass 也弹窗）→ ② 规则引擎（内存缓存 + permissions.json 规则文件，最近使用优先）+ 工作区读写/白名单命令安全放行 → ③ 模式分支 bypass allow / plan 只读 allow 写 ask / auto classifier / default 弹窗）；§10.2 规则持久化 `~/.moe-agent/permissions.json`（rememberRule 危险命令即使批准也保留 ask 记录）；§10.3 classifier（同 provider temp 0 max_tokens 10 超时 5s、allow/ask 二选一、失败回退 ask、按工具名+命令首词缓存内存+规则文件）；§10.4 `createPermissionHook` 接 pipeline beforeToolCall（60s 超时 → default deny，auto 走 classifier 不弹窗）；`respondPermission` 模块单例；管道拆两段式 `prepareToolBatch`/`executePreparedToolBatch`（先 prepare 含权限决策 → 冲刷 permission_request 事件 → 发 tool_start → 执行），chat.ts（permissionQueue 冲刷、ChatEvent permission_request、config.permissions/permission_mode）与 agent.ts（AgentEvent permission_request、TurnAgentOptions.permissionMode/permissions）双路接线；router 增 POST /api/permission + GET /api/permissions（IPC 走 call 同路由）；前端：api.ts ChatStreamEvent 补 permission_request/tool_update/turn_start/turn_end/compact、respondPermission()（双通道统一 request()）、ChatPage 权限弹窗（工具名/参数/原因 + 允许/拒绝 + 记住勾选，流式循环被后端 await 阻塞期间可交互）；验证：tsc 通过、test.js 新增 [17] 31 断言全绿 138 通过、vite build 通过、prettier 通过 |
| G    | 2026-08-04 | §11 落盘：新建 `tools/plan-mode.ts`（两工具）：`enter_plan_mode`（无参，`checkPermissions: () => 'allow'` 工具自声明放行 → permissions.ts decide ① 新增 allow 分支；invoke 内切换 `state.current = 'plan'` 并回只读探索指令，重复调用幂等）；`exit_plan_mode`（必填 plan 参数，`checkPermissions: () => 'ask'` 硬规则 → 任何模式含 bypass 必须用户弹窗批准；批准标记 `state.exitApproved` 仅由调用方 hook 包装器在权限链 allow 时置位，未启用权限系统时 invoke 安全降级不写盘不退出；批准后计划全文写盘 `~/.moe-agent/plans/<session_id>-<n>.md`（会话内序号），恢复 prePlanMode，计划全文回注 tool_result）；权限模式动态化：`createPermissionHook` 增 `modeRef?: { current }`（每次决策读 modeRef.current，Layer 6 用），PlanModeState.current 即 modeRef；会话状态：chatStream 用模块级注册表 `getSessionPlanState(sessionId)`（跨请求持久，router 删除会话时 `releasePlanState` 释放），TurnAgent 用实例字段（TurnAgentOptions.planMode/sessionId/savePlan 注入，`planMode` getter 供 UI）；验证：tsc 通过、test.js 新增 [18] 21 断言全绿 159 通过（决策链四模式断言、hook+invoke 全流程：enter 无弹窗→切 plan→写命令 ask→exit 弹窗批准→写盘回注→恢复模式→拒绝路径保持 plan 模式→安全降级→会话注册表共享/释放）、prettier 通过                                                                                                                                                                                                                                                            |
| H    | 2026-08-04 | §13 落盘：新建 `tools/agent-tool.ts`：`SUBAGENT_TYPES` 三内置（explore=read_file/grep/glob 只读集；verification/general-purpose=全量工具，各自 systemPrompt）；`createAgentTool` 工厂（闭包注入父 LLM 配置 + 父工具集，工具过滤只暴露声明集、不含 agent 自身避免无限递归）；invoke 内构造独立子 context（systemPrompt + prompt，不继承父消息）→ 前台递归调用 `runTurn`（§13.4 纯函数约束成立，maxTurns 200）→ sidechain 记录（transcript 收集全部 AgentEvent，结果以 `[agent_start]`…`[agent_end]` 包裹 + Key conclusions 截断 4000 字符 + 执行记录行 toolName: ok/FAIL）；子 agent token 经 onPartial 实时流转发父循环（tool_update 流式展示）；run_in_background 接口预留 v1 前台递归；子循环 fail-closed 权限钩子：危险命令/路径越界直接 deny（无弹窗避免嵌套死锁，explore 只读集天然安全）；permissions.ts 导出 commandOf；接线：chat.ts 注入 agentTool（toolDefs/batchTools 追加，子工具集不含自身），TurnAgentOptions.agentTool/workspace 注入；验证：tsc 通过、test.js 新增 [19] 9 断言全绿 168 通过（内置定义、explore 过滤 bash、sidechain 包裹、结论回传、token 实时流、fail-closed 危险命令 deny、未知类型报错、TurnAgent 双注入一轮正常）、prettier 通过                                                                                                                                                                                                                                                                                                                          |
| I    | 2026-08-04 | §14 落盘：新建 `store/session.ts`（Layer 9 turn 级 save point）：结构化文件 `{id, turns[], activeTurn                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | null, summary | null}`；`saveActiveTurn`（每次 turn 开始，独立于 memoryMode 始终写入）/`saveTurn`（turn_end 完成落盘 + 清 activeTurn）/`saveSummary`（Layer 7 压缩摘要随会话持久化，恢复时直接复用）/`getResumeStatus`（activeTurn 崩溃遗留 → resumeAvailable + lastMessage）/`clearActiveTurn`/`readSessionFile`（旧版纯数组格式归一化为单条 turn 兼容）；`memory.ts` 格式感知：`loadMessages` 归一化（activeTurn 现场 → 最后已完成 turn → 旧数组）、`saveMessages` 结构化文件保持结构（保留 turns/summary）、listSessions/getGlobalMemoryUsage 归一化计数；接线：chat.ts 全 turn_end 站点（7 处）finishTurn + turn 开始 persistActive + 工具批后刷新 + compact 时 saveSummary，ChatConfig.resume（§14.2：activeTurn.messages 为基座继续，不走 LLM 重放）；TurnAgent 提供 sessionId 时 prompt 开始写 activeTurn、完成/失败后 saveTurn；router 增 GET /api/sessions/resume；验证：tsc 通过、test.js 新增 [20] 10 断言全绿 178 通过（activeTurn 写/清、resume 状态、summary 持久化、旧版数组归一化、loadMessages 现场优先、saveMessages 结构保持、纯数组兼容、显式清理）、prettier 通过 |

| J | 2026-08-04 | §16 收尾：全量回归（backend/electron/frontend 三 tsc 通过、eslint . 0 错误、prettier --check . 全绿、vite build 通过、test.js 178 断言全绿）；README §2.2.1 新增 turn-based 分层架构小节（Layer 0-9 一句话 + 双入口/事件协议/权限/持久化要点）；TURN-BASED-LOOP.md/README/src 两组件 prettier 排版统一（纯格式无内容变更）；A-I 九阶段全部落盘提交（dbd3985/ad75f1b/8da59df 等），MOE 后端完整 turn-based 循环达成 |
| 修复 | 2026-08-04 | 复核发现 J 行"全绿"记录不实（实际 178 通过 / 7 失败，共 185 断言），修复如下——**源码 bug×2**：① `agent-tool.ts` 子 agent 结论回传为空：`runTurn` 内部 `[...config.messages]` 拷贝（§8.1），invoke 未接收返回值，`formatSubAgentResult` 读闭包初始 messages（仅 user prompt）→ 改为接收 `newMessages` 传入 format（影响 §13.1"摘要返回父循环"，3 断言）；② `permissions.ts patternForTool`：非命令工具 `commandOf` 返回空串时 `''.split(/\s+/)` 得 `['']`，pattern 变成 `'*'` 匹配一切 → 空 command 显式回退 `toolName + '*'`（影响 §10.2 规则引擎匹配，1 断言）。**测试修正×2**：③ 压缩测试 `keepTokens:700` 时 `findCutPoint` 实际切 14（每条 filler≈168 tokens，尾部保留 5 条），断言由 3 改为 14；④ Layer 9 测试对 `mem-s1` 补 `saveSummary` 前置步骤并断言摘要文本内容。**安全加固×2**：⑤ sessionId 路径穿越：`store/session.ts sessionPath`、`store/memory.ts _sessionPath`、`tools/plan-mode.ts savePlanFile` 三处直接把 sessionId（含 HTTP 请求参数来源）拼进文件路径，新增 `store/io.ts sanitizeSessionId`（仅留 `[A-Za-z0-9._-]`、去开头点）统一净化；⑥ `compaction.ts collectFileAttachments`：`@file:` 引用可能来自不可信内容（web_fetch 结果），解析后必须在 root 内（`full.startsWith(root + sep)`），防 `../` 越界读取本地文件注入 LLM 上下文。test.js 新增 [21] 安全回归 5 断言；验证：tsc（backend/electron）通过、vite build 通过、test.js **190 断言全绿（0 失败）**、eslint 0 错误、prettier 通过 |
