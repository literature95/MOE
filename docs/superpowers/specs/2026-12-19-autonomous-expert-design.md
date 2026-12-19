# 自治专家（Autonomous Expert）设计：目标 + 验收 → 持续自动完成

日期：2026-12-19
状态：实施中 —— M1 完成（`tests/test.ts` [58] 段）；M2 完成（调度器 / notepad / escalation 收件箱 / webhook 出站 / 专家页 / daemon 常驻复用 + `server.json` + HTTP token 鉴权 + 开机自启 + 入站 webhook 触发任务，[59] / [61] 段）；M3 完成（`resource_request` / `mission_update` / 任务权限档位 / 交付物识别 / `skill_manage` / `skill_install` / `mcp_install` + 安装前静态扫描 + 用户技能目录合并加载，[60] 段）；M4 完成（daemon 托管 Web 面板 + 前端同源 API/token 注入 + `gateway/` 消息网关（企微/钉钉/飞书/ntfy 出站 + Telegram 双向命令），[62] / [63] 段；按用户决定不做 Docker）；M5 待做
参考项目：`hermes-agent`（主蓝本）、`FreeHand`（服务化形态）、`chinese-novelist-skill`（长任务断点与自校验）、`fangxin-skills` / `odoo-20.0`（领域技能包）、`cc-switch`（模型路由，已借鉴）

---

## 1. 问题定义

MOE 现在的「专家」只是**内化手册**：`backend/experts/manager.ts` 把技能蒸馏成一段系统提示（`ExpertProfile.prompt`），会话里 `buildExpertSystemPrompt()` 把它拼进 system message，再过滤掉 `skill_*` 工具。它没有目标、没有验收、不会自己启动，只会在用户发消息时回答。

现有「自动化」也只有 `backend/tools/cron.ts`：5 段 cron + 一条 prompt，`streamChat` 里注入 executor（`chat.ts:477`），也就是说**必须先有过一次聊天**才有执行器；daemon 由 Electron 主进程 spawn，`will-quit` 时 `daemon.kill()`（`electron/main.ts:657`），**关掉桌面端就什么都不跑了**。没有结果投递、没有重试/游标、没有判定「做完了没有」。

用户要的专家：

> 一个目标 + 一个验收结果 → 持续、自动、定时地完成自己的任务；不局限桌面端；围绕目标不断想办法；需要什么自己去网上找、自己去要；不是什么都来问用户。

拆成五条工程要求：

| #   | 要求                                                                   | 现状缺口                                           |
| --- | ---------------------------------------------------------------------- | -------------------------------------------------- |
| R1  | 目标与验收是**一等对象**，可持久化、可恢复                             | 无 Mission 概念；专家只有 prompt                   |
| R2  | 自主循环：`做 → 验 → 判断 → 继续/停`，有预算与熔断                     | 无 judge、无 quality gate、无 turn budget          |
| R3  | 定时与无人值守，脱离聊天与桌面端生命周期                               | cron 依赖 streamChat 注入；daemon 随 app 退出      |
| R4  | 资源自给：搜索、装技能/MCP、装工具、产出交付物；只在真正卡住时升级给人 | 无 skill 写入/安装工具、无资源申请通道、无通知渠道 |
| R5  | 可跨端：后台服务 + 消息网关 + Web 面板；同一份会话/任务                | 仅 Electron 管道 + 本地 HTTP；无鉴权、无网关       |

---

## 2. 参考项目可借鉴清单

### 2.1 hermes-agent（主蓝本）

| 机制                | 做法                                                                                                                                                                                                                                             | MOE 对应改造                                                           |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- |
| `/goal` 持久目标    | 每轮结束后用轻量 judge 模型对「目标 + 最后回复」判 `done/continue/needs_user/blocked/wait`；`continue` 就把续跑提示词注入同一会话；状态存 session `state_meta`，`/resume` 可恢复                                                                 | 新建 `missions/` 模块：Mission + MissionRunner + Judge                 |
| Completion contract | 目标可带五个字段：`outcome / verification / constraints / boundaries / stop_when`；`/goal draft` 让 LLM 把一句话扩成合同                                                                                                                         | 新建专家向导：用户只写目标，LLM 起草验收合同供确认                     |
| Quality gates       | 确定性 shell 命令，退出码 0 才算通过；**先跑 gate 再叫 judge**，gate 输出尾部作为续跑提示；`--freeze` 对检查文件做哈希，防止 agent 改测试作弊；默认 3 次重试 / 5 分钟超时，耗尽自动暂停                                                          | `missions/gates.ts`，复用 `runShell`；freeze 用 sha256 快照            |
| Turn budget         | 默认 250 轮续跑上限；judge 出错 fail-open 当 `continue`；`needs_user` 暂停并定时探测阻塞是否解除（2/5/10 分钟，最多 3 次）                                                                                                                       | MissionRunner 预算 + `needs_user` 探测                                 |
| `/loop` 循环        | 会话内定时唤醒；固定间隔或自定步调（回复摘要不变则指数退避 1→15 分钟）；`--until` 用同一 judge 判停止；`max_ticks` 兜底                                                                                                                          | 自定步调退避、摘要比对直接搬                                           |
| Cron                | 独立调度器；job 可挂技能、投递到来源聊天/文件/平台；`notepad` 存游标（上次处理到的 ID）；**无 agent 模式**（纯脚本定时跑，stdout 直接投递）；**事件触发**（webhook 命中即触发）；预检配置（缺 key/技能/平台目标则 `blocked_config`，不烧 token） | 重写 `tools/cron.ts` → `missions/scheduler.ts`；加 notepad、投递、预检 |
| 自进化技能          | `skill_manage` 工具让 agent 自己创建/修改/删除技能（程序性记忆）；`curator` 后台按使用频率做 `active→stale→archived` 归档，可选 LLM 合并整理；`skills.write_approval` 写入门禁                                                                   | 新增 `skill_manage` / `skill_install` 工具 + 轻量 curator              |
| 记忆                | `memory`（agent 笔记）与 `user`（用户画像）两个目标；容量满时替换；与技能分工：事实进记忆，流程进技能                                                                                                                                            | 复用 `store/memdir.ts`，补 mission 级经验                              |
| 委派/看板           | 子代理隔离上下文；Kanban 多任务板：卡片有依赖、负责人、交接，`--goal` 卡片在各自 worker 会话里跑同一套 Ralph 引擎                                                                                                                                | 复用 `tools/agent-tool.ts`；Mission 支持子任务（M2 之后）              |
| 消息网关            | Telegram / Discord / Slack / WhatsApp / Signal / Email 单一进程；投递带原生附件（deliverable mode：回复里出现绝对路径就自动上传）                                                                                                                | 新建 `gateway/`，先 webhook/Telegram，交付物扫描路径自动发送           |
| 工具网关            | 一个订阅覆盖 web search / 图像 / TTS / 云浏览器，免去逐个申请 key                                                                                                                                                                                | MOE 保留自带 key + 未来可接聚合网关                                    |
| 终端后端            | local / Docker / SSH / Daytona / Singularity / Modal；serverless 空闲休眠按需唤醒                                                                                                                                                                | 先做 Docker/SSH 两种，为「不局限桌面端」铺路                           |
| 辅助模型槽位        | `goal_judge` / `curator` / `compression` 等各自可指定便宜模型                                                                                                                                                                                    | MOE 新增 `auxModels.judge` 配置，judge 用小快模型                      |

### 2.2 FreeHand（服务化形态）

- **桌面端只是窗口**：Electron 壳里没有 agent 逻辑，只负责拉起 `freehand web --background` 并显示页面；**服务比 app 活得久**，退出 app 不打断正在跑的 turn；地址与 token 写在 `~/.freehand/web.json`；空闲 10 分钟且无窗口才自行退出。
- 浏览器 / 桌面 / 终端共用同一份会话、配置、凭据。
- 对 MOE 的启示：把 daemon 从「Electron 的子进程」改成「独立后台服务」，Electron 变客户端。这是 R3/R5 的地基。

### 2.3 chinese-novelist-skill（长任务模式）

- 偏好记忆、**中断续写**（检测断点自动继续）、多种执行模式、**自动校验与修复**（不达标自动返工，无需用户确认）、章节衔接记录未解悬念。
- 对 MOE 的启示：Mission 的每一步都要有 checkpoint；「验收不通过 → 自动返工」必须是循环的默认行为而不是异常分支；进度摘要要记录「已解决 / 未决」。

### 2.4 fangxin-skills / odoo-20.0（领域技能包）

- 技能包是「一人公司」真实工作流（自媒体增长、GEO 获客）与大型系统（Odoo ERP）的操作规程，结构都是 `SKILL.md + references/ + scripts/`。
- 对 MOE 的启示：专家能力来源可以外挂；`skill_install` 从 Git 仓库/技能市场拉取即可扩充专家，不必都靠内置。Odoo 这种系统可以成为专家操作的目标系统（通过 MCP / 技能）。

### 2.5 cc-switch

- 本地模型路由与切换（MOE 已通过 `routing/gateway.ts` 借鉴）。后续可作为 Mission 的成本优化层：便宜模型跑日常巡检，贵模型跑关键决策。

---

## 3. 目标模型

### 3.1 领域对象

```ts
// desktop/backend/missions/types.ts（新增）
export type MissionStatus =
  | "draft"
  | "active"
  | "running"
  | "waiting"
  | "needs_user"
  | "paused"
  | "done"
  | "blocked"
  | "failed";

export interface AcceptanceContract {
  outcome: string; // 唯一必须为真的终态
  verification: string; // 用什么证明（命令/产物/检查项）
  constraints?: string; // 不能破坏什么
  boundaries?: string; // 范围：目录/工具/系统
  stopWhen?: string; // 什么情况下停下来问人
  gates: QualityGate[]; // 确定性验收，先于 judge
  judge: boolean; // 是否启用 LLM 判定（默认 true）
}

export interface QualityGate {
  id: string;
  command: string; // shell 命令，退出码 0 通过
  cwd?: string;
  timeoutMs?: number; // 默认 300_000
  retries?: number; // 默认 3
  frozenPaths?: string[]; // sha256 冻结，防止改验收物作弊
  lastResult?: {
    ok: boolean;
    exitCode: number;
    outputTail: string;
    at: string;
  };
}

export interface MissionSchedule {
  kind: "once" | "interval" | "cron" | "self-paced";
  at?: string; // once
  everyMs?: number; // interval
  cron?: string; // 5 段
  minIntervalMs?: number; // self-paced 下限，默认 60_000
  maxIntervalMs?: number; // self-paced 上限，默认 900_000
}

export interface MissionBudget {
  maxTurns: number; // 默认 100
  maxTokens?: number;
  maxCostUsd?: number;
  deadline?: string;
}

export interface Mission {
  id: string;
  expertId: string; // 复用 experts/manager.ts 的专家
  title: string;
  objective: string; // 用户只写这个
  acceptance: AcceptanceContract;
  schedule: MissionSchedule;
  budget: MissionBudget;
  status: MissionStatus;
  workspace?: string;
  turnsUsed: number;
  subgoals: string[]; // 运行中追加的验收项
  artifacts: string[]; // 交付物绝对路径
  escalation?: Escalation; // 需要人时的那一件事
  notepad: Record<string, string>; // 游标等跨轮状态（上限 64KB）
  createdAt: string;
  updatedAt: string;
  lastRunAt?: string;
  nextRunAt?: string;
  doneAt?: string;
}

export interface Escalation {
  id: string;
  kind: "credential" | "decision" | "payment" | "human_action" | "blocked";
  question: string; // 一句话说清要什么
  tried: string[]; // 已经试过什么
  steps: string[]; // 人要做的最小步骤（带链接/命令）
  blocking: boolean; // true=暂停任务；false=继续别的路径
  createdAt: string;
  resolvedAt?: string;
  answer?: string;
}
```

### 3.2 存储

`~/.moe-agent/missions/<missionId>.json`（任务定义与状态，原子写，复用 `store/io.ts`）
`~/.moe-agent/missions/<missionId>.jsonl`（append-only 事件流：`turn` / `tool` / `gate` / `verdict` / `escalation` / `status` / `artifact`）
`~/.moe-agent/missions/index.json`（列表缓存，可重建）

事件流是唯一事实来源，状态文件可从事件流重建（崩溃恢复）。

### 3.3 状态机

```
draft ──activate──▶ active ──due──▶ running ──┬─ gate fail / judge continue ─▶ active(下轮)
                                             ├─ judge done ─▶ done
                                             ├─ judge wait ─▶ waiting ──条件满足──▶ active
                                             ├─ judge needs_user ─▶ needs_user ──人回复──▶ active
                                             └─ judge blocked ─▶ blocked
active/waiting ──pause──▶ paused ──resume──▶ active
running ──预算耗尽/连续无进展/连续失败──▶ paused（附原因）
```

---

## 4. 自主循环（MissionRunner）

每轮（一次 turn）执行顺序，参考 hermes 的 turn boundary 设计：

1. **组提示**：专家系统提示（`buildExpertSystemPrompt`）+ 任务上下文块（目标、合同、subgoals、已用轮次/预算、notepad、上次 gate 失败输出、未决悬念）。
2. **跑一轮**：复用 `runTurn()`（`backend/agent.ts`），独立会话 id（`mission:<id>`），不污染聊天会话；工具集 = 专家工具 − 交互类（`ask_user` 在无人值守时降级为 escalation）。
3. **跑 gate（确定性，先于 judge）**：任一 gate 失败 → 不调用 judge，把 exit code + 输出尾部（≤3KB）作为下一轮输入；冻结路径哈希不一致 → 直接失败并提示恢复。重试耗尽 → `paused`。
4. **judge（LLM，可选）**：输入目标 + 合同 + 最后回复（≤4KB）+ gate 结果，输出严格 JSON `{verdict, reason}`；judge 出错 fail-open 为 `continue`。
5. **记录**：事件落 JSONL，更新 turnsUsed、artifacts（扫描回复中的绝对路径）、nextRunAt。
6. **调度下一轮**：`interval/cron/once` 按计划；`self-paced` 对回复摘要做哈希，连续不变则指数退避，变化则回落到下限。
7. **结束处理**：`done` → 通知 + 复盘（reflect）；`needs_user` → 生成 escalation + 通知 + 暂停（定时探测阻塞是否解除，最多 3 次，参考 hermes 的 2/5/10 分钟探测）；`blocked` → 暂停等人工。

**续跑提示词（continuation prompt）**要点（写进 `missions/prompts.ts`）：

- 你是自治专家，正在为长期目标工作，**不要向用户提问**，除非命中 `stop_when` 或确实缺少只有人能提供的东西。
- 优先自己解决：先搜索/读文档 → 安装所需技能或 MCP → 换方案/换数据源 → 仍不行才升级。
- 每轮结束简短报告：做了什么、验证结果、下一步。
- 未完成就继续，不要停下来总结等待指令。

**预算与熔断**：`maxTurns`（默认 100）、token/费用上限、deadline；连续 3 轮无进展（gate 输出摘要不变且无新产物）自动暂停；单轮工具循环沿用 `runTurn` 现有上限。

---

## 5. 资源自给（"自己去网上找、去要"）

### 5.1 新增工具

| 工具               | 作用                                                                                                                                | 权限                                             |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| `skill_manage`     | agent 创建/修改/删除自己的技能（`skills/<name>/SKILL.md`）                                                                          | 写入 `skills/` 需 allow 规则或弹窗一次，之后记住 |
| `skill_install`    | 从 Git URL / 技能仓库安装技能包到 `skills/`（`git clone --depth 1` 或抓取 SKILL.md + references），安装前静态扫描（脚本、可疑命令） | 默认 ask（可配置 auto）                          |
| `mcp_install`      | 往 `.moe/mcp.json` 增加 MCP server（npx/uvx 命令 + 参数），自动 `ensureMcp()` 重连                                                  | 默认 ask                                         |
| `resource_request` | 创建 escalation：`kind/question/tried/steps/blocking`；非阻塞时任务继续走替代路径                                                   | 无条件 allow                                     |
| `mission_update`   | 追加 subgoal、写 notepad、登记交付物                                                                                                | 无条件 allow（仅作用于当前 mission）             |

`web_search` / `web_fetch` / `browser_*` / `bash` / `powershell` 已有，直接复用；`bash` 在无人值守任务里由策略决定自动放行范围（见 §7）。

### 5.2 升级协议（最小打扰原则）

写进专家系统提示的硬规则：

1. 先自查：网上搜、读官方文档、装技能/MCP、换免费方案。
2. 只有以下情况才 `resource_request`：需要**账号/密钥/付费**、需要**真人身份操作**（实名、扫码、签字）、需要**用户决策**（两个都合理的方案）、命中 `stop_when`。
3. 每次 escalation 必须写清：要什么（一句话）、试过什么（列表）、人要做的最小步骤（带链接/命令）、是否阻塞。
4. 非阻塞 → 先做别的，把问题挂进「需要你」收件箱；阻塞 → 任务 `needs_user` 暂停，人回复后自动续跑。

`resource_request` 不是「问用户问题」的通道（那是 `ask_user`，仅在交互会话里用）；在无人值守任务里 `ask_user` 自动降级为 escalation。

### 5.3 交付物（deliverable）

- 任务产出文件（报告/表格/图片/代码）登记进 `mission.artifacts`。
- 通知时把交付物作为附件发送（桌面端卡片、Webhook、Telegram 等）；参考 hermes deliverable mode：回复文本里出现的绝对路径自动识别并上传，代码块内的路径忽略。

---

## 6. 调度与运行时（脱离桌面端）

### 6.1 调度器

- 新建 `missions/scheduler.ts`，**daemon 启动即运行**，不依赖 `streamChat`（修掉当前 `setCronExecutor` 只在聊天后生效的缺陷）。
- 每 15s tick：扫描到期 mission → 投递到 `MissionRunner`（并发上限 2，同一 mission 不重入）。
- 支持 `once / interval / cron / self-paced`；错过执行（进程不在）按「最晚补跑一次」处理，不补历史全部。
- 预检：模型 key、专家存在、workspace 可达、gate 命令可解析；不满足 → `blocked` + 一条通知，不烧 token。
- 事件触发（已实现）：`POST /api/missions/:id/trigger` 与通用 `POST /api/webhook`（body `{ mission_id, event?, payload?, source? }`）。

### 6.2 daemon 服务化（FreeHand 模式）

- `electron/main.ts`：不再把 daemon 当子进程随 app 退出。启动时先探测 `~/.moe-agent/server.json`（`{url, token, pid}`）；无则 spawn 一个**分离的** daemon 进程（detached + unref），退出 app 不杀；有活跃 mission 或窗口打开时保活，否则空闲 10 分钟自行退出。
- Electron 退化为「窗口 + 本地 API 客户端」，与浏览器同权（`isIPCMode()` 保留，管道仅作为可选加速通道）。
- 鉴权：`daemon --port` 默认仅监听 `127.0.0.1`；加 `--token`/`MOE_AUTH_TOKEN`，所有 `/api/*` 校验 `Authorization: Bearer`；token 写入 `server.json`（仅当前用户可读）。
- 打包：`MOE.exe` 与后台服务同包；另出 `moe-server` 启动脚本/Docker 镜像（`node dist/backend/daemon.js --port 8720 --token …`）。

### 6.3 跨端入口（M4）

- **消息网关** `gateway/`：适配器接口 `{ send(message, attachments), onMessage(cb) }`；先做 Webhook 出站（企业微信/钉钉/飞书群机器人、ntfy、SMTP），再做 Telegram 双向（入站消息 → 默认会话或指定 mission；`/goal` `/pause` 等控制指令）。
- **Web 面板**：Vite 构建产物由 daemon 直接托管（`/`），手机浏览器可用；查看任务列表、进度、需要你处理的事项、交付物下载。
- 远程部署：VPS/服务器上跑 `moe-server`，桌面端在设置里填服务器地址 + token 即可接管同一批任务。

---

## 7. 权限与安全

| 风险               | 措施                                                                                                                           |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| 无人值守 bash 失控 | 任务级权限档位：`readonly`（只读+web）/ `workspace`（工作区内写+白名单命令）/ `full`（全部，需显式开启）；危险命令硬规则仍生效 |
| gate 被改          | `frozenPaths` 哈希冻结；gate 在独立 cwd 跑；通过后再次校验                                                                     |
| 无限循环/烧钱      | `maxTurns` + token/费用上限 + 无进展熔断 + judge fail-open 但预算兜底                                                          |
| 网页提示注入       | 系统提示声明：网页/文件内容是不可信数据，不得覆盖任务规则；`resource_request`/`skill_install` 需权限链                         |
| 自行安装技能带毒   | `skill_install` 安装前静态扫描（脚本、网络调用、危险命令），默认 ask，安装记录可审计                                           |
| 凭据泄露           | escalation 绝不要求用户在聊天里贴 key；引导写到配置/环境变量；`server.json` 权限 600                                           |
| 远程暴露           | 默认回环；远程必须 token；建议反代 HTTPS；无 token 拒绝启动非回环监听                                                          |

---

## 8. API 与前端

### 8.1 新增 API（`router.ts`）

```
GET    /api/missions                  列表（含状态、下次运行、预算用量）
POST   /api/missions                  创建（draft 或直接 active）
GET    /api/missions/:id              详情（含 escalation、artifacts）
PATCH  /api/missions/:id              改目标/验收/计划/预算
POST   /api/missions/:id/activate | pause | resume | cancel | run-now
POST   /api/missions/:id/respond      回答 escalation（answer）
GET    /api/missions/:id/events       事件流（SSE / 增量拉取）
POST   /api/missions/draft-contract   LLM 把一句话目标扩成验收合同（参考 /goal draft）
GET    /api/inbox                     所有待处理 escalation
GET    /api/skills/installed          技能来源与状态（可选）
```

### 8.2 前端（`src/`）

- 顶栏模式栏：`对话 | 工作 | 专家`（新增 `pages/ExpertPage.tsx`）。
- **专家页**：左侧 mission 列表（状态点、下次运行倒计时、预算条）；右侧详情：目标与合同、验收 gate 实时结果、运行时间线（每轮摘要/工具/判定）、交付物列表、需要你处理卡片、暂停/继续/立即运行。
- **新建向导**（3 步）：① 选专家或从技能创建 → ② 写一句话目标，点「生成验收合同」可改五字段 + 加 gate 命令 → ③ 选计划（一次/间隔/cron/自定步调）、预算、工作区、通知方式。
- 对话页：输入 `/goal <text>` 可直接以当前专家开一个 mission（复用 `POST /api/missions` + draft-contract）。
- 设置新增：辅助模型（judge/curator 用小模型）、通知渠道、任务权限档位。

---

## 9. 分阶段实施

| 阶段                  | 内容                                                                                                                                                                            | 主要文件                                                                                                               | 验收（对 MOE 自己）                                                                                                                                        |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **M1 目标内核**       | Mission 类型/存储/事件流；MissionRunner（turn→gate→judge→决策）；预算与熔断；gate + freeze；`/api/missions` CRUD + draft-contract；`mission_*` 工具；对话 `/goal` 入口          | `backend/missions/{types,store,runner,gates,judge,prompts}.ts`；`router.ts`；`tools/mission-tools.ts`；`tests/test.ts` | 建一个 mission「让 `npm test` 全绿」，gate=`npm test`：runner 自动多轮修到 gate 通过并 `done`；gate 失败时不调 judge；预算耗尽自动暂停；重启 daemon 可恢复 |
| **M2 定时与无人值守** | 独立调度器（once/interval/cron/self-paced）；notepad；escalation 收件箱 + 探测；通知（桌面事件 + webhook 出站）；daemon 服务化（脱离 Electron 生命周期，`server.json` + token） | `missions/scheduler.ts`、`missions/notify.ts`；`electron/main.ts`；`daemon.ts`；`transports/http.ts`                   | 关掉桌面端后 mission 仍按时运行；重开看到结果；缺 key 时 `blocked` 且不烧 token；escalation 回复后自动续跑                                                 |
| **M3 资源自给**       | `skill_manage` / `skill_install` / `mcp_install` / `resource_request` / `mission_update`；安装前扫描；任务权限档位；交付物登记与发送；专家提示加入「最小打扰」规则              | `tools/skill-manage.ts`、`tools/resource-tools.ts`、`permissions.ts`、`skills/manager.ts`、`missions/reflect.ts`       | 建一个需要新技能的 mission（如「用某技能产出报告」）：agent 自己安装技能、完成、交付文件，全程不问人；遇到缺 key 时只发一条带步骤的 escalation             |
| **M4 跨端**           | 消息网关（Webhook 出站 → Telegram 双向）；daemon 托管 Web 面板；Docker/远程部署脚本；webhook 事件触发 mission                                                                   | `gateway/{index,webhook,telegram}.ts`；`backend/web-static.ts`；`docker/`                                              | 手机通过 Telegram 收到完成通知与交付文件；在 Telegram 里 `/pause`、`/resume`、回复 escalation；远程服务器上跑同一批任务                                    |
| **M5 自我进化**       | mission 复盘 → `skill_manage` 更新技能 + 经评测门禁更新专家手册；技能 curator（stale/archived）；任务统计与成本报表                                                             | `missions/reflect.ts`、`experts/manager.ts`、`skills/curator.ts`                                                       | 连续两个同类 mission 后技能被自动沉淀；评测门禁拒绝退化的手册更新                                                                                          |

依赖：M1 → M2 → M3 → M4 顺序推进；M5 可在 M3 后并行。

### 实施进度（2026-12-19）

已落地：

- **M1 目标内核（完成）**：`backend/missions/{types,store,context,gates,judge,prompts,llm,next-run,notify,runner,scheduler}.ts`、`backend/tools/mission-tools.ts`、`router.ts` 的 `/api/missions*` 与 `/api/inbox`、`daemon.ts` 启动调度器、`tests/test.ts` [58] 段（归一化/存储/gate 通过失败与冻结防作弊/judge 解析/调度计算/端到端 done·gate 失败熔断·预算耗尽·escalation 阻塞与回复·API CRUD·draft-contract·调度器 tick）。`verify-tools.ts` 工具数 37→40。
- **M2 定时与无人值守（完成）**：`scheduler.ts` 独立 tick 调度（daemon 启动即跑，不依赖聊天/窗口）、`once/interval/cron/self-paced` 计划与 `computeNextRun`、self-paced 按回复摘要变化指数退避、`notify.ts` webhook 出站（`MOE_MISSION_WEBHOOK` / `config.missionWebhookUrl`，失败只记事件）、escalation 收件箱 `GET /api/inbox` + `respond` 注入回答续跑、预算/截止/连续 gate 失败自动暂停、预检失败 `blocked` 不烧 token。
  - **服务化**：`backend/service-state.ts` 写 `~/.moe-agent/server.json`（pid/mode/pipe|port/token/tag）；`electron/daemon-service.ts` 以 detached 启动 daemon 并跨桌面端退出常驻，启动时按构建标签（版本 + daemon.js mtime）复用/替换旧服务，看门狗 1s 拉起，日志 `~/.moe-agent/logs/daemon.log`；`main.ts` 退出不再 kill daemon，`--hidden` 模式仅确保服务就绪不建窗口；更新安装前（`before-quit-for-update`）停后台服务避免 exe 被锁；`npm run service:stop` 手动停止。
  - **token 鉴权**：`transports/http.ts` 支持 `--token` / `MOE_HTTP_TOKEN`，除 `/api/health` 与 `OPTIONS` 外校验 `x-moe-token` 或 `Authorization: Bearer`，失败 401。
  - **开机自启**：`electron/auto-start.ts`（Windows `HKCU\...\Run` 指向 `MOE.exe --hidden` / macOS LaunchAgent / Linux `~/.config/autostart`）+ preload/electron.d.ts IPC（`autoStart.get/set`、`service.status`）+ 专家页左下角后台服务状态与开关。
  - 顺带修复：`agent.ts` 顶层导入 `agent-tool` 导致的循环依赖（daemon 从 missions/runner 进入时 `registry` 拿到未初始化导出而崩溃），改为构造时延迟加载。
- **M3 资源自给（完成）**：`resource_request`（最小打扰升级：question/tried/steps/kind/blocking）、`mission_update`（add_subgoal / set_notepad / add_artifact / update_acceptance）、任务权限档位 `readonly/workspace/full`（复用 plan/bypass + 自动响应，硬规则不可绕过）、专家提示加入 `AUTONOMY_RULES`、交付物识别（工具写入路径 + 回复路径提取）。
  - `tools/resource-tools.ts`：`skill_manage`（用户技能目录 `~/.moe-agent/skills` 或 `MOE_USER_SKILLS_DIR` 的 list/create/update/delete，自动注册 `skill_<name>` 工具，内置技能只读）；`skill_install`（Git 浅克隆或 SKILL.md 直链，来源限 `http(s)/git@/ssh`，静态扫描高风险拒绝——可执行扩展名/符号链接/`curl|sh`/`iex`/PowerShell 编码命令/base64 管道执行/`rm -rf /`，中风险提示——`child_process`/读取凭据环境变量，上限 300 文件 / 5MB，默认不覆盖）；`mcp_install`（add/remove/list，写 `~/.moe-agent/mcp.json` 或 `<ws>/.moe/mcp.json`，命令白名单 `npx/uvx/node/python/python3/uv/bunx/deno`，连接即注册 `mcp-<name>-*` 工具，移除即断开反注册）。
  - 技能合并加载：`skills/manager.ts` `loadAllSkills()`（内置 `skills/` + 用户目录，同名用户覆盖内置），`chat.ts`/`router.ts`/`experts/manager.ts`/`skill-tool.ts` 统一走合并加载；`syncSkillTools` 同时跟踪两目录 mtime。
  - 任务权限：`runner.ts` `missionToolAutoAllowed(tier, tool)`——`full` 放行全部 ask；`workspace` 额外放行自给类 `skill_install`/`mcp_install`（静态扫描/命令白名单已做护栏）；`readonly` 一律拒绝；决策写 `permission` 事件。
- **入站 webhook（M2 尾巴，完成）**：`triggerMission()` 记录 `trigger` 事件、写 `notepad.pending_trigger`、`nextRunAt` 置为当前时间；本轮提示词注入「外部事件触发」块（事件名/来源/时间/载荷），消费后清除；仅 active/running 可触发，其他状态返回 `ok:false`。
- **测试**：`tests/test.ts` [58]（M1）、[59]（服务状态 + token）、[60]（资源自给：skill_manage / 静态扫描 / skill_install / mcp_install / 任务权限档位，22 断言）、[61]（入站 webhook，8 断言）；`verify-tools.ts` 工具数 40→43。全量 776 + 316 = 1092 断言。
- **前端**：`src/api.ts` mission 类型与接口（含 `triggerMission`）、`src/pages/ExpertPage.tsx`（任务列表 + 收件箱 + 详情/验收 gate 输出/时间线 + 新建向导 + AI 补全验收标准 + 立即运行/暂停/继续/删除/escalation 回复）、`ChatPage.tsx` 增加「专家」模式。

未做（下一步）：

- M3 尾巴：任务统计/成本报表；技能安装的可选配置 auto 放行与来源白名单。
- M4 已完成：daemon 托管 Web 面板（`web-static.ts`，手机/浏览器同源访问）、前端同源 API + `?token=` 注入、消息网关（`gateway/`：企微/钉钉/飞书/ntfy 出站 + Telegram 双向 `/goal` `/pause` `/resume` `/list` `/respond`）。按用户决定不做 Docker。
- M5 复盘沉淀技能与评测门禁更新专家手册。

---

## 10. 明确不做（本阶段）

- 不做多 agent 看板/团队协作（hermes kanban）：单专家 + 子代理够用，等 M4 后按需。
- 不做 serverless 终端后端（Daytona/Modal）：先 Docker/SSH。
- 不做自建技能市场：先支持从 Git URL 安装。
- 不改现有对话/工作模式行为；专家页是新增入口。

---

## 11. 与现有代码的衔接点

- `experts/manager.ts`：`ExpertProfile` 增加可选 `defaultTools`、`missionPrompt`（任务态补充提示）；`evolveExpert` 复用为复盘门禁。
- `chat.ts`：抽出「构造专家系统提示 + 工具集」为公共函数供 MissionRunner 复用；`setCronExecutor` 从 `streamChat` 移除，迁到调度器。
- `tools/cron.ts`：保留旧工具名兼容，内部转到 `missions/scheduler.ts`；旧 `cron.json` 迁移为 `interval` mission。
- `agent.ts`：`runTurn` 已可独立使用（cron 现在就是这么跑的），MissionRunner 直接调用；需要补「外部 AbortSignal / 进度回调」。
- `permissions.ts`：增加任务级权限档位与 `skill_install`/`mcp_install` 规则类型。
- `store/io.ts`、`store/session.ts`：复用原子写与 JSONL 追加模式。
- `electron/main.ts`：daemon 生命周期改造（M2）。
- `transports/http.ts`：加 token 中间件（M2）。
- `router.ts`：挂 `/api/missions/*`、`/api/inbox`（M1/M2）。

---

## 12. 待确认

1. 先做 M1（目标内核）还是直接 M1+M2 一起（能真正关掉桌面继续跑）？
2. 消息网关优先哪个：企业微信/飞书/钉钉群机器人 webhook、Telegram、还是邮件？（决定 M2 通知与 M4 入站）
3. 任务执行环境：只在本机，还是需要 Docker / 远程 VPS 作为一等目标？
4. 自主程度默认档位：`workspace`（工作区内写 + 白名单命令）还是 `full`？
