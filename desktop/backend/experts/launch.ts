// 专家启动规格（Expert launch spec）
// 借鉴 Orca 的 AcpLaunchSpec：把每位专家抽象成一份统一的「可派发智能体规格」，
// 目录查表（listExpertLaunchSpecs / expertLaunchSpecFor）供上层按 id 加载使用。
// 消费方：agent 工具（subagent_type=expert + expert_id，或 subagent_type=expert:<id>）、
// 任务派生（mission_spawn 继承/指定 expert_ids）。
import { getExpert, listExperts, type ExpertProfile } from './manager'
import { buildExpertSystemPrompt } from '../skills/manager'

export const EXPERT_AGENT_PREFIX = 'expert:'

export interface ExpertLaunchSpec {
  id: string
  /** 派发名：expert:<id>（作为 agent 工具的 subagent_type） */
  agentType: string
  name: string
  description: string
  /** 专家系统提示：内化手册注入（已去掉交互式 choices 输出要求） */
  systemPrompt: string
  /** 工具白名单；空数组 = 全部工具 */
  allowedTools: string[]
  /** 专家指定模型（可选，覆盖父会话模型） */
  model?: string
  version: number
  sourceSkill: string
  triggers: string[]
}

const CHOICES_HINT_RE = /\n*当你认为有多个可行方案时[\s\S]*$/m

export function expertAgentType(id: string): string {
  return `${EXPERT_AGENT_PREFIX}${id}`
}

/** 解析 expert:<id> 形式的派发名；非专家前缀返回 null */
export function parseExpertAgentType(type: string): string | null {
  const t = String(type || '').trim()
  if (!t.startsWith(EXPERT_AGENT_PREFIX)) return null
  const id = t.slice(EXPERT_AGENT_PREFIX.length).trim()
  return id || null
}

export function buildExpertLaunchSpec(expert: ExpertProfile): ExpertLaunchSpec {
  const systemPrompt = buildExpertSystemPrompt('', expert).replace(CHOICES_HINT_RE, '').trimEnd()
  return {
    id: expert.id,
    agentType: expertAgentType(expert.id),
    name: expert.name,
    description: expert.description || '',
    systemPrompt,
    allowedTools: [...(expert.allowedTools || [])],
    model: expert.model,
    version: expert.version,
    sourceSkill: expert.sourceSkill,
    triggers: [...(expert.triggers || [])],
  }
}

/** 按专家 id 或派发名（expert:<id>）查启动规格 */
export function expertLaunchSpecFor(idOrType: string): ExpertLaunchSpec | null {
  const raw = String(idOrType || '').trim()
  if (!raw) return null
  const id = parseExpertAgentType(raw) || raw
  const expert = getExpert(id)
  return expert ? buildExpertLaunchSpec(expert) : null
}

/** 专家目录：所有已内化专家都可作为独立智能体被派发 */
export function listExpertLaunchSpecs(): ExpertLaunchSpec[] {
  return listExperts().map(buildExpertLaunchSpec)
}

/** 目录文本（供 agent 工具描述 / 提示词展示） */
export function formatExpertCatalog(specs: ExpertLaunchSpec[] = listExpertLaunchSpecs()): string {
  if (!specs.length) return '（当前没有已内化专家；可用 expert_forge 按需构建）'
  return specs
    .map((s) => `- ${s.agentType}（${s.name}）：${s.description || '内化专家'}`)
    .join('\n')
}
