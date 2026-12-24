// 使用记录与复盘（接入 llm-wiki 协作层 + ERM + Quipu 写时门控）：
// - 使用记录落 governance/usage.json，并按运行时真实检索列表 retrieved 做 ERM 选择性归因
// - 确定性复盘只把教训追加到 notes/lessons.md（review_required: true，待人工确认），不改 MoE.md
// - LLM 候选手册一律提交修订提案（governance/proposals.json），只有人工采纳才写入 MoE.md
import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { readJson, writeJson } from '../store/io'
import {
  DEFAULT_EXPERT_MAX_CHARS,
  MAX_HISTORY,
  clampMaxChars,
  getExpert,
  getExpertsDir,
  runExpertLLM,
  saveExpert,
  stripSkillRouting,
  type EvolveResult,
  type ExpertLLMConfig,
  type ExpertProfile,
} from './manager'
import { getExpertDir, safeExpertId } from './wiki'
import { ensureMoeFoundation } from './foundation'
import {
  appendExpertAudit,
  createExpertProposal,
  gateExpertWrite,
  isExpertLocked,
} from './governance'
import { appendNoteLines, preflightExpertWrite } from './write-gate'
import { attributeExpertUsage, evolveExpertIndex } from './index-evolution'

export type ExpertUsageSource = 'chat' | 'mission' | 'agent' | 'manual'
export type ExpertUsageOutcome = 'success' | 'fail' | 'corrected' | 'unknown'

export interface ExpertUsageEntry {
  id: string
  at: string
  source: ExpertUsageSource
  outcome: ExpertUsageOutcome
  /** 本次输入（用户请求 / 子任务 prompt / 任务提示，截断保存） */
  input: string
  /** 本次输出（专家回复 / 子代理结论，截断保存） */
  output: string
  /** 用户反馈或纠偏说明（自训练的核心信号） */
  feedback?: string
  sessionId?: string
  missionId?: string
  /** 本次运行时实际检索注入的知识文档路径（ERM 选择性归因依据） */
  retrieved?: string[]
}

export interface ExpertDataPatch {
  name?: string
  description?: string
  prompt?: string
  allowedTools?: string[]
  model?: string | null
  triggers?: string[]
}

export interface ExpertDataUpdateOptions {
  /** 版本校验：客户端持有的版本号；与当前不一致时拒绝写入（防覆盖） */
  baseVersion?: number
  actor?: 'human' | 'auto'
}

export interface TrainFromUsageOptions {
  llm?: ExpertLLMConfig
  /** 默认 true；无完整 LLM 配置时自动退回确定性沉淀 */
  useLLM?: boolean
  /** 参与训练的使用记录条数（最近 N 条，默认 20） */
  maxEntries?: number
  note?: string
}

export interface TrainFromUsageResult extends EvolveResult {
  usedEntries: number
  proposalId?: string
}

const MAX_USAGE_ENTRIES = 100
const USAGE_INPUT_CHARS = 4000
const USAGE_OUTPUT_CHARS = 4000
const USAGE_FEEDBACK_CHARS = 1000

function usageFile(expertId: string): string {
  const safe = safeExpertId(expertId)
  return path.join(getExpertDir(safe), 'governance', 'usage.json')
}

function legacyUsageFile(expertId: string): string {
  return path.join(getExpertsDir(), `${safeExpertId(expertId)}.usage.json`)
}

function readAllUsage(expertId: string): ExpertUsageEntry[] {
  if (!safeExpertId(expertId)) return []
  let file = usageFile(expertId)
  if (!fs.existsSync(file)) {
    for (const cand of [
      path.join(getExpertDir(expertId), 'usage.json'),
      path.join(getExpertDir(expertId), 'sources', 'usage.json'),
      legacyUsageFile(expertId),
    ]) {
      if (fs.existsSync(cand)) {
        file = cand
        break
      }
    }
  }
  const raw = readJson<ExpertUsageEntry[]>(file, [])
  return Array.isArray(raw) ? raw.filter((e) => e && typeof e === 'object' && e.id) : []
}

/** 列出专家的使用记录（按时间正序，取最近 limit 条） */
export function listExpertUsage(expertId: string, limit = 50): ExpertUsageEntry[] {
  const all = readAllUsage(expertId)
  const n = Math.max(1, Math.min(MAX_USAGE_ENTRIES, Math.floor(limit)))
  return all.slice(-n)
}

/** 追加一条使用记录（自动记录与手动记录共用；专家不存在时忽略）；并选择性归因到索引 */
export function recordExpertUsage(
  expertId: string,
  entry: Omit<ExpertUsageEntry, 'id' | 'at'> & { id?: string; at?: string }
): ExpertUsageEntry | null {
  if (!getExpert(expertId)) return null
  const full: ExpertUsageEntry = {
    id: entry.id || `u-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 6)}`,
    at: entry.at || new Date().toISOString(),
    source: entry.source,
    outcome: entry.outcome,
    input: String(entry.input || '').slice(0, USAGE_INPUT_CHARS),
    output: String(entry.output || '').slice(0, USAGE_OUTPUT_CHARS),
    feedback: entry.feedback ? String(entry.feedback).slice(0, USAGE_FEEDBACK_CHARS) : undefined,
    sessionId: entry.sessionId,
    missionId: entry.missionId,
    retrieved: Array.isArray(entry.retrieved)
      ? entry.retrieved.map((x) => String(x)).slice(0, 20)
      : undefined,
  }
  const all = readAllUsage(expertId)
  writeJson(usageFile(expertId), [...all, full].slice(-MAX_USAGE_ENTRIES))
  try {
    attributeExpertUsage(expertId, {
      input: full.input,
      output: full.output,
      outcome: full.outcome,
      feedback: full.feedback,
      retrieved: full.retrieved,
    })
  } catch {
    /* 索引归因失败不影响使用记录落盘 */
  }
  return full
}

export function clearExpertUsage(expertId: string): void {
  if (!safeExpertId(expertId)) return
  writeJson(usageFile(expertId), [])
}

/** 数据层可编辑：改名/描述/手册/工具白名单/模型/触发场景；改手册自动升版并留历史 */
export function updateExpertData(
  expertId: string,
  patch: ExpertDataPatch,
  opts: ExpertDataUpdateOptions = {}
): ExpertProfile {
  const expert = getExpert(expertId)
  if (!expert) throw new Error(`未找到专家：${expertId}`)
  if (typeof opts.baseVersion === 'number' && opts.baseVersion !== expert.version) {
    throw new Error(
      `版本冲突：专家已被更新到 v${expert.version}（提交基于 v${opts.baseVersion}），请刷新后重试`
    )
  }
  const now = new Date().toISOString()
  const next: ExpertProfile = { ...expert, updatedAt: now }
  const changed: string[] = []
  if (patch.name !== undefined) {
    const gate = gateExpertWrite('name', patch.name)
    if (!gate.ok) throw new Error(`写时门控拒绝：${gate.reason}`)
    const name = gate.text.trim()
    if (name !== expert.name) changed.push('name')
    next.name = name
  }
  if (patch.description !== undefined) {
    next.description = String(patch.description).trim().slice(0, 500)
    if (next.description !== expert.description) changed.push('description')
  }
  if (patch.allowedTools !== undefined) {
    const list = Array.isArray(patch.allowedTools) ? patch.allowedTools : []
    next.allowedTools = [...new Set(list.map((x) => String(x).trim()).filter(Boolean))]
    changed.push('allowedTools')
  }
  if (patch.model !== undefined) {
    const m = patch.model ? String(patch.model).trim() : ''
    next.model = m || undefined
    changed.push('model')
  }
  if (patch.triggers !== undefined) {
    const list = Array.isArray(patch.triggers) ? patch.triggers : []
    next.triggers = [...new Set(list.map((x) => String(x).trim()).filter(Boolean))]
    changed.push('triggers')
  }
  if (patch.prompt !== undefined) {
    const gate = gateExpertWrite('prompt', patch.prompt)
    if (!gate.ok) throw new Error(`写时门控拒绝：${gate.reason}`)
    const prompt = gate.text
    if (prompt !== expert.prompt) {
      const actor = opts.actor || 'human'
      const pre = preflightExpertWrite('MoE.md', { actor, explicitHuman: actor === 'human' })
      if (!pre.ok) throw new Error(`preflight 拒绝：${pre.reason}`)
      const maxChars = clampMaxChars(Math.max(DEFAULT_EXPERT_MAX_CHARS, prompt.length))
      next.prompt = ensureMoeFoundation(prompt.slice(0, maxChars))
      next.version = expert.version + 1
      next.promptNote = 'manual-edit'
      next.history = [
        ...expert.history,
        {
          version: expert.version,
          at: expert.updatedAt,
          note: expert.promptNote,
          prompt: expert.prompt,
        },
      ].slice(-MAX_HISTORY)
      changed.push('prompt')
    }
  }
  saveExpert(next)
  appendExpertAudit(expertId, {
    actor: opts.actor || 'human',
    action: 'data:update',
    detail: changed.length ? `字段：${changed.join(', ')}` : '无字段变化',
    version: next.version,
  })
  if (changed.includes('prompt')) {
    try {
      evolveExpertIndex(expertId, { audit: false })
    } catch {
      /* 索引演化失败不影响保存 */
    }
  }
  return next
}

function formatUsageForPrompt(entries: ExpertUsageEntry[]): string {
  return entries
    .map((e, i) => {
      const head =
        `#${i + 1} [${e.at.slice(0, 19)}] 来源=${e.source} 结果=${e.outcome}` +
        (e.feedback ? ` 反馈=${e.feedback}` : '')
      return `${head}\n输入：${e.input.slice(0, 600)}\n输出：${e.output.slice(0, 600)}`
    })
    .join('\n\n')
    .slice(0, 12000)
}

/** 确定性沉淀：只采信明确反馈与失败/纠正信号，不凭空推断 */
function deriveLessons(entries: ExpertUsageEntry[]): string[] {
  const out: string[] = []
  for (const e of entries) {
    const fb = (e.feedback || '').trim()
    if (fb) {
      out.push(`- ${fb}`)
      continue
    }
    if (e.outcome === 'fail') {
      out.push(`- 在「${e.input.slice(0, 40)}」场景下曾未达成目标：先自检再交付，写清依据与边界。`)
    } else if (e.outcome === 'corrected') {
      out.push(`- 在「${e.input.slice(0, 40)}」场景下曾被纠正：避免重复同类问题。`)
    }
  }
  return [...new Set(out)]
}

function mergeLessons(prompt: string, lessons: string[]): string {
  if (!lessons.length) return prompt
  const marker = '\n\n## 使用复盘（自动沉淀）\n'
  const idx = prompt.indexOf(marker)
  const base = idx >= 0 ? prompt.slice(0, idx) : prompt
  const existing = (idx >= 0 ? prompt.slice(idx + marker.length) : '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
  const merged = [...existing]
  for (const l of lessons) {
    const core = l.replace(/^- /, '').trim()
    if (!core) continue
    if (merged.some((m) => m.includes(core))) continue
    merged.push(`- ${core}`)
  }
  return `${base}${marker}${merged.join('\n')}`
}

/**
 * 根据使用记录自训练：读最近 N 条使用记录（输入/输出/结果/反馈）→ 生成候选手册 →
 * 有评测用例则跑门禁（候选严格优于当前才采纳），无 LLM 时用确定性复盘沉淀。
 * 审核锁开启时：候选转为修订提案，等待人工审核（不直接改 wiki/core.md）。
 */
export async function trainExpertFromUsage(
  expertId: string,
  opts: TrainFromUsageOptions = {}
): Promise<TrainFromUsageResult> {
  const expert = getExpert(expertId)
  if (!expert) throw new Error(`未找到专家：${expertId}`)
  const entries = listExpertUsage(expertId, opts.maxEntries ?? 20)
  if (!entries.length) {
    return { applied: false, reason: '暂无使用记录，先让专家干活或手动记录一次使用', expert, usedEntries: 0 }
  }
  const maxChars = clampMaxChars(Math.max(DEFAULT_EXPERT_MAX_CHARS, expert.prompt.length))
  const useLLM = opts.useLLM !== false && !!opts.llm?.provider && !!opts.llm?.model
  const note = opts.note || `usage-train (${entries.length} 条记录)`
  let candidatePrompt = ''
  if (useLLM) {
    const system =
      '你是专家复盘助手，负责根据专家的真实使用记录起草内化手册修订候选。' +
      '只从明确信号学习（用户反馈/纠偏、失败或纠正结果），不要凭空推断；' +
      '保留原有有效规则，把可复用的教训写成可执行准则，删除被证明无效或重复的内容；' +
      '用第二人称“你”，不出现“调用技能/加载技能”等字样，不提及 skill_*；只输出完整 markdown 手册，不要解释。'
    const user =
      `专家：${expert.name}\n当前手册（v${expert.version}，共 ${expert.prompt.length} 字）：\n${expert.prompt}\n\n` +
      `【使用记录】\n${formatUsageForPrompt(entries)}\n\n` +
      `请输出完整新版手册草稿，严格不超过 ${maxChars} 个字符。`
    candidatePrompt = stripSkillRouting(await runExpertLLM(opts.llm, system, user, maxChars)).trim()
  }

  // 铁律：MoE.md 永远只由人工直改或人工采纳修订提案写入；AI 绝不直接改写手册。
  if (candidatePrompt) {
    if (candidatePrompt === expert.prompt) {
      return { applied: false, reason: '候选手册与当前一致', expert, usedEntries: entries.length }
    }
    const proposal = createExpertProposal(expertId, {
      title: '使用复盘 LLM 候选手册',
      source: 'train',
      candidate: candidatePrompt,
      reason: `${note}（AI 生成，需人工采纳后才写入 MoE.md）`,
      baseVersion: expert.version,
    })
    appendExpertAudit(expertId, {
      actor: 'auto',
      action: 'train:proposal',
      detail: `候选手册进入修订提案 ${proposal.id}，MoE.md 未改动`,
      version: expert.version,
    })
    return {
      applied: false,
      reason: 'LLM 候选手册已提交「门控治理」修订提案，人工采纳后才会写入 MoE.md',
      expert,
      usedEntries: entries.length,
      proposalId: proposal.id,
    }
  }

  // 确定性复盘：只把明确教训追加到 notes/lessons.md（带证据、review_required: true），不改手册不升版
  const lessons = deriveLessons(entries)
  if (!lessons.length) {
    return {
      applied: false,
      reason: '使用记录里没有反馈或失败/纠正信号，无法提炼教训',
      expert,
      usedEntries: entries.length,
    }
  }
  if (isExpertLocked(expertId)) {
    const preview = mergeLessons(expert.prompt, lessons).slice(0, maxChars)
    const proposal = createExpertProposal(expertId, {
      title: '审核锁下的复盘候选（参考）',
      source: 'train',
      candidate: preview,
      reason: `审核锁开启，AI 复盘笔记写入被拦截（${note}）`,
      baseVersion: expert.version,
    })
    return {
      applied: false,
      reason: '审核锁已开启：AI 复盘写入被拦截，候选已转修订提案（即使采纳也只由你确认）',
      expert,
      usedEntries: entries.length,
      proposalId: proposal.id,
    }
  }
  const added = appendNoteLines(expertId, 'lessons', lessons, {
    actor: 'auto',
    evidence: ['governance/usage.json'],
  })
  return {
    applied: added > 0,
    reason:
      added > 0
        ? `已将 ${added} 条复盘教训写入 notes/lessons.md（review_required: true，待人工确认），MoE.md 未改动`
        : '这些教训已在 notes/lessons.md 中，未重复写入，MoE.md 未改动',
    expert: getExpert(expertId) || expert,
    usedEntries: entries.length,
  }
}
