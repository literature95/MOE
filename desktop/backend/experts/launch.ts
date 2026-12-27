// 专家启动规格（Expert launch spec）
// 借鉴 Orca 的 AcpLaunchSpec：把每位专家抽象成一份统一的「可派发智能体规格」，
// 目录查表（listExpertLaunchSpecs / expertLaunchSpecFor）供上层按 id 加载使用。
// 消费方：agent 工具（subagent_type=expert + expert_id，或 subagent_type=expert:<id>）、
// 任务派生（mission_spawn 继承/指定 expert_ids）。
import { getExpert, listExperts, type ExpertProfile } from './manager'
import { buildExpertSystemPrompt } from '../skills/manager'
import { searchExpertWiki } from './index-evolution'
import { buildExpertSkillSupplement } from './skill-supplement'
import { buildOkfInjection } from './okf-query'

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
  const systemPrompt =
    buildExpertSystemPrompt('', expert).replace(CHOICES_HINT_RE, '').trimEnd() +
    buildExpertSkillSupplement(expert.id)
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

export const RUNTIME_WIKI_BUDGET = 2500

/**
 * 运行时知识注入：MoE.md（schema 手册）由外层常驻注入，这里只读 KeyStore 检索 notes/wiki 命中页。
 * 同时返回本次实际注入的文档路径 retrieved，供 ERM 使用后做精确的选择性归因。
 * 未经人工确认的 AI 笔记/页面显式标注「AI 草稿，未经人工确认」，让模型知道可信等级。
 */
export function retrieveExpertWiki(
  expertId: string,
  query?: string,
  opts?: { limit?: number; budgetChars?: number }
): { text: string; retrieved: string[] } {
  const q = String(query || '').trim()
  if (!q) return { text: '', retrieved: [] }
  try {
    const { hits, chars } = searchExpertWiki(expertId, q, {
      limit: opts?.limit ?? 3,
      budgetChars: opts?.budgetChars ?? RUNTIME_WIKI_BUDGET,
    })
    if (!hits.length) return { text: '', retrieved: [] }
    const parts = hits
      .map((h) => {
        const badge = h.reviewRequired ? '（AI 草稿，未经人工确认）' : ''
        return `### ${h.title}${badge}\n${h.body}`
      })
      .join('\n\n')
    return {
      text: `\n\n## 按索引检索到的相关知识（${hits.length} 页 · ${chars} 字）\n${parts}`,
      retrieved: hits.map((h) => h.path),
    }
  } catch {
    return { text: '', retrieved: [] }
  }
}

export function buildExpertWikiContext(expertId: string, query?: string): string {
  // 优先 OKF v0.3 渐进披露（根 index.md 锚点 + 多字段 BM25 + 1-hop 认知边）
  try {
    const okf = buildOkfInjection(expertId, String(query || ''), { budgetChars: RUNTIME_WIKI_BUDGET })
    if (okf.trim()) return okf
  } catch {
    /* 降级到旧 KeyStore 检索 */
  }
  return retrieveExpertWiki(expertId, query).text
}

export function buildExpertRuntimePrompt(expert: ExpertProfile, query?: string): string {
  const base = buildExpertLaunchSpec(expert).systemPrompt
  return base + buildExpertWikiContext(expert.id, query)
}
