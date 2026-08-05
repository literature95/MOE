// Layer 6 Plan Mode：enter_plan_mode / exit_plan_mode 两工具（见 TURN-BASED-LOOP.md §11）
// 状态变更在 invoke 闭包内完成；exit 的 ask 由 checkPermissions 硬规则保证（任何模式必须用户批准）
import fs from 'fs'
import path from 'path'
import os from 'os'
import type { PermissionMode, ToolDef } from '../types'
import { sanitizeSessionId } from '../store/io'

export const ENTER_PLAN_MODE_TOOL_NAME = 'enter_plan_mode'
export const EXIT_PLAN_MODE_TOOL_NAME = 'exit_plan_mode'

export interface PlanModeState {
  active: boolean
  prePlanMode: PermissionMode | null
  /** 当前权限模式（hook 的 modeRef 动态读取，plan 模式切换/恢复都改这里） */
  current: PermissionMode
  planCount: number
  exitApproved: boolean
}

export function createPlanModeState(current: PermissionMode): PlanModeState {
  return { active: false, prePlanMode: null, current, planCount: 0, exitApproved: false }
}

export interface PlanModeAdapter {
  getPermissionMode(): PermissionMode
  setPermissionMode(mode: PermissionMode): void
  savePlan(plan: string): string
}

export const PLAN_MODE_ENTER_INSTRUCTIONS =
  'Entered plan mode. Now focus on exploring the codebase and designing an implementation approach. ' +
  'In plan mode: 1) thoroughly explore existing patterns; 2) identify similar features and their trade-offs; ' +
  '3) consider multiple approaches; 4) design a concrete implementation strategy; ' +
  '5) when ready, call exit_plan_mode with the complete plan to present it for approval. ' +
  'Remember: DO NOT write or edit any files yet. Read-only exploration and planning only.'

export function createPlanModeTools(
  adapter: PlanModeAdapter,
  state: PlanModeState
): { enterPlanModeTool: ToolDef; exitPlanModeTool: ToolDef } {
  const enterPlanModeTool: ToolDef = {
    name: ENTER_PLAN_MODE_TOOL_NAME,
    description:
      'Requests permission to enter plan mode for complex tasks requiring exploration and design before writing code',
    parameters: {},
    concurrent: true,
    // 工具声明总是放行：进入 plan 模式本身无副作用（§11.1）
    checkPermissions: () => 'allow',
    invoke: () => {
      if (state.active) return 'Already in plan mode. Continue read-only exploration and design.'
      state.active = true
      state.prePlanMode = adapter.getPermissionMode()
      adapter.setPermissionMode('plan')
      return PLAN_MODE_ENTER_INSTRUCTIONS
    },
  }

  const exitPlanModeTool: ToolDef = {
    name: EXIT_PLAN_MODE_TOOL_NAME,
    description:
      "Exits plan mode: presents the final plan for approval. Requires user approval; on approval the plan is saved to disk and normal permission mode is restored",
    parameters: {
      type: 'object',
      properties: {
        plan: { type: 'string', description: 'The complete implementation plan to present for approval' },
      },
      required: ['plan'],
    },
    // 硬规则 ask：任何模式（含 bypass）都必须用户批准（§11.1 ExitPlanModeTool.checkPermissions）
    checkPermissions: () => 'ask',
    invoke: (args) => {
      const plan = String((args && args.plan) || '').trim()
      if (!plan) return 'Error: missing plan text. Provide the complete plan in the plan argument.'
      // 未启用权限系统/未获批准时安全降级：不写盘、不退出
      if (!state.exitApproved) {
        return 'Plan not approved yet: exiting plan mode requires user approval. Continue refining the plan.'
      }
      state.exitApproved = false
      if (!state.active) return `Plan saved without plan mode.\n\n## Plan\n\n${plan}`
      const filePath = adapter.savePlan(plan)
      state.active = false
      adapter.setPermissionMode(state.prePlanMode || 'default')
      state.prePlanMode = null
      return (
        `Plan approved and saved to ${filePath}. Plan mode exited, normal permission mode restored. ` +
        `Now continue implementing according to the approved plan.\n\n## Approved plan\n\n${plan}`
      )
    },
  }

  return { enterPlanModeTool, exitPlanModeTool }
}

export function isPlanModeTool(name: string): boolean {
  return name === ENTER_PLAN_MODE_TOOL_NAME || name === EXIT_PLAN_MODE_TOOL_NAME
}

export function getPlansDir(): string {
  return path.join(os.homedir(), '.moe-agent', 'plans')
}

// 默认计划写盘：~/.moe-agent/plans/<sessionId>-<n>.md（n 为会话内计划序号）
export function savePlanFile(plan: string, sessionId: string, state: PlanModeState, dir?: string): string {
  const plansDir = dir || getPlansDir()
  fs.mkdirSync(plansDir, { recursive: true })
  state.planCount += 1
  const filePath = path.join(plansDir, `${sanitizeSessionId(sessionId)}-${state.planCount}.md`)
  fs.writeFileSync(filePath, plan, 'utf-8')
  return filePath
}

// 默认 adapter：权限模式跟随 state.current（供 hook 的 modeRef 动态读取）
export function defaultPlanAdapter(sessionId: string, state: PlanModeState, dir?: string): PlanModeAdapter {
  return {
    getPermissionMode: () => state.current,
    setPermissionMode: (mode) => {
      state.current = mode
    },
    savePlan: (plan) => savePlanFile(plan, sessionId, state, dir),
  }
}

// 会话级 plan 状态注册表：chatStream 每请求新建，状态跨请求随会话持久（§11.1 随 TurnAgent state）
const sessionPlanStates = new Map<string, PlanModeState>()

export function getSessionPlanState(sessionId: string, currentMode: PermissionMode): PlanModeState {
  let s = sessionPlanStates.get(sessionId)
  if (!s) {
    s = createPlanModeState(currentMode)
    sessionPlanStates.set(sessionId, s)
  }
  return s
}

export function releasePlanState(sessionId: string): void {
  sessionPlanStates.delete(sessionId)
}
