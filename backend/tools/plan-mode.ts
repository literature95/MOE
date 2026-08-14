// Layer 6 Plan Mode：enter_plan_mode / exit_plan_mode 两工具（见 TURN-BASED-LOOP.md §11）
// 状态变更在 invoke 闭包内完成；exit 的 ask 由 checkPermissions 硬规则保证（任何模式必须用户批准）
// T2.6 升级：plan 升级为磁盘资产（planFile/planContent 回写 + loadPlanFile 恢复）+
//           allowedPrompts 类级预授权（exit_plan_mode 携带 Tool:pattern 数组 → allow 规则 source:'plan'）
import fs from 'fs'
import path from 'path'
import os from 'os'
import type { PermissionMode, ToolDef } from '../types'
import { sanitizeSessionId } from '../store/io'
import type { PermissionManager } from '../permissions'

export const ENTER_PLAN_MODE_TOOL_NAME = 'enter_plan_mode'
export const EXIT_PLAN_MODE_TOOL_NAME = 'exit_plan_mode'

export interface PlanModeState {
  active: boolean
  prePlanMode: PermissionMode | null
  /** 当前权限模式（hook 的 modeRef 动态读取，plan 模式切换/恢复都改这里） */
  current: PermissionMode
  planCount: number
  exitApproved: boolean
  /** T2.6 当前会话关联的 plan 磁盘文件绝对路径（写盘后回写，压缩器重注入用） */
  planFile?: string
  /** T2.6 plan 内容缓存（重注入用，避免每次重读盘） */
  planContent?: string
}

export function createPlanModeState(current: PermissionMode): PlanModeState {
  return { active: false, prePlanMode: null, current, planCount: 0, exitApproved: false }
}

export interface PlanModeAdapter {
  getPermissionMode(): PermissionMode
  setPermissionMode(mode: PermissionMode): void
  savePlan(plan: string): string
  /** T2.6 exit_plan_mode 通过后批量写 allowedPrompts 为 allow 规则（source:'plan'） */
  rememberPlanRules?(allowedPrompts: string[], planFile: string): void
}

export const PLAN_MODE_ENTER_INSTRUCTIONS =
  'Entered plan mode. Now focus on exploring the codebase and designing an implementation approach. ' +
  'In plan mode: 1) thoroughly explore existing patterns; 2) identify similar features and their trade-offs; ' +
  '3) consider multiple approaches; 4) design a concrete implementation strategy; ' +
  '5) when ready, call exit_plan_mode with the complete plan to present it for approval. ' +
  'Remember: DO NOT write or edit any files yet. Read-only exploration and planning only.'

/**
 * T2.6 解析 allowedPrompts 数组（格式 "Tool:pattern"，与 permissions.patternForTool 对齐）
 * - "Bash:npm install*" → { tool: 'Bash', pattern: 'npm install*' }
 * - "write_file:src/*" → { tool: 'write_file', pattern: 'src/*' }
 * - 缺冒号或空段跳过；首字母大小写不敏感保留原值（pattern 引擎用 startsWith）
 */
export function parseAllowedPrompts(input: string[]): Array<{ tool: string; pattern: string }> {
  const out: Array<{ tool: string; pattern: string }> = []
  for (const raw of input) {
    if (typeof raw !== 'string') continue
    const idx = raw.indexOf(':')
    if (idx <= 0) continue
    const tool = raw.slice(0, idx).trim()
    const pattern = raw.slice(idx + 1).trim()
    if (!tool || !pattern) continue
    out.push({ tool, pattern })
  }
  return out
}

export function createPlanModeTools(
  adapter: PlanModeAdapter,
  state: PlanModeState
): { enterPlanModeTool: ToolDef; exitPlanModeTool: ToolDef } {
  const enterPlanModeTool: ToolDef = {
    name: ENTER_PLAN_MODE_TOOL_NAME,
    description:
      'Requests permission to enter plan mode for complex tasks requiring exploration and design before writing code',
    parameters: { type: 'object', properties: {}, required: [] },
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
      "Exits plan mode: presents the final plan for approval. Requires user approval; on approval the plan is saved to disk and normal permission mode is restored. " +
      'T2.6: optional allowedPrompts array ("Tool:pattern") pre-authorizes tool calls the plan needs, e.g. ["Bash:npm install*","write_file:src/*"]',
    parameters: {
      type: 'object',
      properties: {
        plan: { type: 'string', description: 'The complete implementation plan to present for approval' },
        allowedPrompts: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Optional pre-authorization list in "Tool:pattern" format (e.g. "Bash:npm install*", "write_file:src/*"). Approved alongside the plan; cleared when the session ends or a new plan is approved.',
        },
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
      // T2.6 allowedPrompts 解析（无论 plan 模式是否激活都尝试，便于"无 plan 模式直接批准计划"场景）
      const allowedPrompts = Array.isArray((args as { allowedPrompts?: unknown }).allowedPrompts)
        ? ((args as { allowedPrompts: string[] }).allowedPrompts)
        : []
      if (!state.active) {
        // 未进入 plan 模式但用户批准：仅写盘（plan 模式无需还原），不写 allowedPrompts（避免无主授权）
        const filePath2 = adapter.savePlan(plan)
        return `Plan saved without plan mode.\n\n## Plan\n\n${plan}`
      }
      const filePath = adapter.savePlan(plan)
      // T2.6 写 allowedPrompts 为 allow 规则（adapter 缺省不写，仅 chat 装配路径注入 permissionManager）
      if (allowedPrompts.length && adapter.rememberPlanRules) {
        adapter.rememberPlanRules(allowedPrompts, filePath)
      }
      state.active = false
      adapter.setPermissionMode(state.prePlanMode || 'default')
      state.prePlanMode = null
      return (
        `Plan approved and saved to ${filePath}. Plan mode exited, normal permission mode restored. ` +
        (allowedPrompts.length
          ? `${allowedPrompts.length} allowedPrompts pre-authorized (cleared on session end or next plan). `
          : '') +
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
// T2.6：同步回写 state.planFile / state.planContent（压缩器重注入用，避免每次重读盘）
export function savePlanFile(plan: string, sessionId: string, state: PlanModeState, dir?: string): string {
  const plansDir = dir || getPlansDir()
  fs.mkdirSync(plansDir, { recursive: true })
  state.planCount += 1
  const filePath = path.join(plansDir, `${sanitizeSessionId(sessionId)}-${state.planCount}.md`)
  fs.writeFileSync(filePath, plan, 'utf-8')
  state.planFile = filePath
  state.planContent = plan
  return filePath
}

/**
 * T2.6 从磁盘恢复最新 plan 文件（按文件名末尾数字取最大序号）
 * 用于 resume 联动：daemon 崩溃 / 会话恢复后还原 planFile/planContent 供压缩器重注入
 * 返回 { file, content } 或 null（无文件 / 读取失败）
 */
export function loadPlanFile(sessionId: string, dir?: string): { file: string; content: string } | null {
  const plansDir = dir || getPlansDir()
  if (!fs.existsSync(plansDir)) return null
  const sid = sanitizeSessionId(sessionId)
  const prefix = sid + '-'
  let latest: { file: string; n: number } | null = null
  for (const name of fs.readdirSync(plansDir)) {
    if (!name.startsWith(prefix) || !name.endsWith('.md')) continue
    const nStr = name.slice(prefix.length, -3)
    const n = parseInt(nStr, 10)
    if (!Number.isFinite(n)) continue
    if (!latest || n > latest.n) latest = { file: path.join(plansDir, name), n }
  }
  if (!latest) return null
  try {
    const content = fs.readFileSync(latest.file, 'utf-8')
    return { file: latest.file, content }
  } catch (_e) {
    return null
  }
}

// 默认 adapter：权限模式跟随 state.current（供 hook 的 modeRef 动态读取）
// T2.6：可选注入 permissionManager 实现 rememberPlanRules（exit_plan_mode 批量预授权）
export function defaultPlanAdapter(
  sessionId: string,
  state: PlanModeState,
  dir?: string,
  opts?: { permissionManager?: PermissionManager }
): PlanModeAdapter {
  const pm = opts?.permissionManager
  return {
    getPermissionMode: () => state.current,
    setPermissionMode: (mode) => {
      state.current = mode
    },
    savePlan: (plan) => savePlanFile(plan, sessionId, state, dir),
    rememberPlanRules: pm
      ? (allowedPrompts, planFile) => {
          const parsed = parseAllowedPrompts(allowedPrompts)
          // 先清空本会话上一批 plan 规则（防止多次 exit_plan_mode 累积），再写入新批
          pm.clearPlanRules()
          for (const { tool, pattern } of parsed) {
            pm.rememberRule(tool, pattern, 'allow', '', `Plan approved: ${planFile}`, 'plan')
          }
        }
      : undefined,
  }
}

// 会话级 plan 状态注册表：chatStream 每请求新建，状态跨请求随会话持久（§11.1 随 TurnAgent state）
// T2.6 resume 联动：opts.resume=true 时调 loadPlanFile 恢复 planFile/planContent（active 不恢复，避免误入只读模式）
const sessionPlanStates = new Map<string, PlanModeState>()

export function getSessionPlanState(
  sessionId: string,
  currentMode: PermissionMode,
  opts?: { resume?: boolean; plansDir?: string }
): PlanModeState {
  let s = sessionPlanStates.get(sessionId)
  if (!s) {
    s = createPlanModeState(currentMode)
    // T2.6 resume：从磁盘恢复最新 plan 文件路径 + 内容（不恢复 active，避免误入只读模式）
    if (opts?.resume) {
      const loaded = loadPlanFile(sessionId, opts.plansDir)
      if (loaded) {
        s.planFile = loaded.file
        s.planContent = loaded.content
      }
    }
    sessionPlanStates.set(sessionId, s)
  }
  return s
}

/**
 * T2.6 释放会话级 plan 状态：删除内存 state + 清空本会话写入的 source:'plan' 规则
 * 调用点：DELETE /api/sessions（router.ts:288）
 */
export function releasePlanState(sessionId: string, manager?: PermissionManager): void {
  sessionPlanStates.delete(sessionId)
  if (manager) manager.clearPlanRules()
}
