// 任务契约版本 + 版本匹配指南（P2-10）：指南与运行时同一份代码打包，
// Agent / 外部系统通过 GET /api/missions/guide 读取当前版本的工具合同与协作约定，避免文档与实现漂移。

/** 任务协作契约版本：新增/修改工具语义时递增 */
export const MISSION_CONTRACT_VERSION = 2

export interface MissionGuide {
  version: number
  topic: string
  text: string
}

const MISSION_GUIDE_TEXT = `# MOE 任务协作指南（mission contract v${MISSION_CONTRACT_VERSION}）

## 模型
- 任务（Mission）：目标 + 验收合同（outcome / verification / gates / judge）+ 预算 + 调度。
- 状态：draft / active / running / waiting（等子任务、等回答、等决策门）/ needs_user / paused / done / blocked / failed。
- 父子关系：父任务用 mission_spawn 派生子任务；子任务 parentId 指向父任务，最多两层（子任务不能再派生）。
- 工作区：git 仓库为子任务建独立 worktree（分支 moe/<child>，记录 base ref，共享 node_modules，复制 .worktreeinclude 列出的文件）；非 git 工作区复制独立目录副本。

## 工具
- mission_create：创建任务（对话中）；objective 必填，可带 verification / gates / schedule / max_turns / workspace / permission_tier。
- mission_update：action =
  - add_subgoal(text) 追加验收项
  - set_notepad(key, value) 写临时游标/进度（单值 ≤16KB、总 ≤64KB）
  - add_artifact(path) 登记交付物
  - update_acceptance(verification/constraints/boundaries/stop_when)
  - add_milestone(label, stage?) 记录关键里程碑
  - set_memory(key=persona|notes, value) 写长期记忆（人设/事实/偏好/教训）
  - undo_memory 撤销上一次记忆整理
  - add_trigger(event, source?) / remove_trigger(event, source?) 管理事件触发规则（支持 github.* 与 *）
- mission_spawn：subtasks[{ objective, title?, verification?, gates?, base_ref?, model?, temperature? }] 派生子 Agent；expert_id 可选。
- mission_report：子 Agent 每轮结束前必须调用；outcome=succeeded|failed，summary（做了什么/发现了什么/还剩什么），files（改动文件）。
- mission_ask：子任务向父任务提问（question、options 可选、blocking 默认 true）；blocking 后本轮结束，父任务回答后子任务被唤醒。
- mission_answer：父任务回答子任务提问（child_id、answer、deny?、reason?）；拒绝时 reason 说明替代做法。
- mission_gate：action=create(question、options?) 创建阻塞自己的决策门；action=resolve(gate_id、resolution、reason?) 裁决（父任务裁决子任务，或用户通过界面裁决根任务）。首个裁决生效，不同答案报 answer_conflict。
- resource_request：确实需要人处理（账号/密钥/付费/真人操作）时向用户发起最小打扰请求。

## 提示词块
- 子 Agent 系统提示注入 WORKER_CONTRACT；派生了子任务的父任务注入 COORDINATOR_CONTRACT。
- 子任务结果注入父任务提示时优先使用 mission_report 回执（outcome/summary/files），没有回执时回退最近回复。
- 父任务回答注入子任务提示（notepad.last_parent_answer）；父任务提示列出子任务待回答问题与待裁决决策门。

## 事件触发
- 任务 triggers: [{ event, source? }]；事件名支持精确匹配、github.* 前缀通配、*。
- 通用入口 POST /api/events { event, payload?, source? }；GitHub 入口 POST /api/webhooks/github（按 X-GitHub-Event 与 action/conclusion 归一化，如 github.pull_request.opened、github.check_run.failed）。

## 记忆与巡检
- 记忆分两层：persona（人设与约束，稳定）、notes（事实/偏好/教训）；临时进度写 notepad。
- 记忆整理（POST /api/missions/:id/memory/upkeep）由模型归并去重，整理前保存快照，可 POST /api/missions/:id/memory/undo 撤销。
- 只读巡检（POST /api/missions/:id/lookaround）不改工作区，只生成最多 3 条建议，可采纳（转 subgoal）或忽略。

## 事件类型（时间线）
status / turn_start / turn_end / tool / gate / verdict / escalation / artifact / spawn / milestone / notify / permission / trigger / error / report / ask / decision / memory / suggestion / workspace
`

export function getMissionGuide(topic = 'mission'): MissionGuide {
  return {
    version: MISSION_CONTRACT_VERSION,
    topic,
    text: MISSION_GUIDE_TEXT,
  }
}
