// 专家培养与内化（Expert cultivation）
// 核心思路：技能（SKILL.md + references）只是训练材料，不是运行时要去查的工具。
// compile 把技能蒸馏成一份紧凑的「内化手册」，直接注入系统提示（单一专家，无多技能路由）；
// refine 用最近对话/用户反馈迭代手册并保留版本快照，rollback 可回滚。
// 上下文纪律：一个会话只认一个专家（config.expert_id），手册长度有硬上限（默认 8000 字符）。
import crypto from 'crypto'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { getLLM } from '../models/llm'
import { readJson, writeJson } from '../store/io'
import { loadMessages } from '../store/memory'
import { loadSkillsFromDir } from '../skills/manager'
import type { Skill } from '../skills/manager'
import { getSkillsDir } from '../paths'

export interface ExpertVersion {
  version: number
  at: string
  note: string
  prompt: string
}

export interface ExpertProfile {
  id: string
  name: string
  description: string
  /** 内化手册：直接注入系统提示的专家本能（不是待检索的技能全文） */
  prompt: string
  version: number
  sourceSkill: string
  /** 训练材料目录索引（references 文件名；供审计/后续迭代） */
  referenceIndex: string[]
  allowedTools: string[]
  triggers: string[]
  model?: string
  createdAt: string
  updatedAt: string
  promptNote: string
  /** 历史版本（保留最近 MAX_HISTORY 个，可回滚） */
  history: ExpertVersion[]
}

export interface ExpertLLMConfig {
  provider?: string
  base_url?: string
  api_key?: string
  model?: string
  temperature?: number
  max_tokens?: number
}

export interface CompileOptions {
  /** 是否用 LLM 蒸馏（默认 true；无完整 LLM 配置或调用失败时自动退回确定性压缩） */
  useLLM?: boolean
  llm?: ExpertLLMConfig
  maxChars?: number
  /** 测试用：覆盖技能根目录 */
  skillsDir?: string
  note?: string
}

export interface RefineOptions {
  llm?: ExpertLLMConfig
  sessionId?: string
  notes?: string
  maxChars?: number
  note?: string
}

export const DEFAULT_EXPERT_MAX_CHARS = 8000
const MIN_EXPERT_MAX_CHARS = 1000
const MAX_EXPERT_MAX_CHARS = 20000
const MAX_HISTORY = 5
const MAX_MATERIAL_FILES = 60
const MAX_MATERIAL_CHARS = 80000
const MAX_LLM_SOURCE_CHARS = 60000

export function getExpertsDir(): string {
  return process.env.MOE_EXPERTS_DIR || path.join(os.homedir(), '.moe-agent', 'experts')
}

/** 稳定、可读且无路径风险的专家 id（非 ASCII 名称回退 hash） */
export function sanitizeExpertId(name: string): string {
  const slug = String(name)
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
  const hash = crypto.createHash('sha1').update(String(name)).digest('hex').slice(0, 6)
  return slug ? `${slug}-${hash}` : `expert-${hash}`
}

function safeExpertId(id: string): string {
  return String(id).replace(/[^A-Za-z0-9_-]/g, '')
}

function expertFile(id: string): string {
  return path.join(getExpertsDir(), `${safeExpertId(id)}.json`)
}

export function listExperts(): ExpertProfile[] {
  const dir = getExpertsDir()
  if (!fs.existsSync(dir)) return []
  const out: ExpertProfile[] = []
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.json')) continue
    const p = readJson<ExpertProfile | null>(path.join(dir, f), null)
    if (p && typeof p.id === 'string' && typeof p.prompt === 'string') out.push(p)
  }
  return out.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
}

export function getExpert(id: string): ExpertProfile | null {
  const safe = safeExpertId(id)
  if (!safe) return null
  const p = readJson<ExpertProfile | null>(expertFile(safe), null)
  if (!p || typeof p.prompt !== 'string') return null
  return p
}

export function saveExpert(profile: ExpertProfile): void {
  writeJson(expertFile(profile.id), profile)
}

export function deleteExpert(id: string): boolean {
  const safe = safeExpertId(id)
  if (!safe) return false
  const file = expertFile(safe)
  if (!fs.existsSync(file)) return false
  fs.unlinkSync(file)
  return true
}

function clampMaxChars(v?: number): number {
  const n = Number.isFinite(v as number) ? Number(v) : DEFAULT_EXPERT_MAX_CHARS
  return Math.min(MAX_EXPERT_MAX_CHARS, Math.max(MIN_EXPERT_MAX_CHARS, Math.trunc(n)))
}

function isTextFile(name: string): boolean {
  return /\.(md|markdown|txt|json|ya?ml|csv)$/i.test(name)
}

/** 读取技能目录下除 SKILL.md 外的训练材料（references 等），总量受限防上下文爆炸 */
function collectMaterials(skill: Skill): Array<{ name: string; text: string }> {
  const dir = skill.sourceDir
  if (!dir || !fs.existsSync(dir)) return []
  const out: Array<{ name: string; text: string }> = []
  let total = 0
  const walk = (current: string): void => {
    if (out.length >= MAX_MATERIAL_FILES || total >= MAX_MATERIAL_CHARS) return
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (out.length >= MAX_MATERIAL_FILES || total >= MAX_MATERIAL_CHARS) return
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) {
        walk(full)
      } else if (entry.isFile()) {
        const rel = path.relative(dir, full).replace(/\\/g, '/')
        if (rel === 'SKILL.md' || rel === '_meta.json' || !isTextFile(rel)) continue
        try {
          const text = fs.readFileSync(full, 'utf-8')
          const remaining = MAX_MATERIAL_CHARS - total
          const clipped = text.slice(0, remaining)
          if (!clipped.trim()) continue
          out.push({ name: rel, text: clipped })
          total += clipped.length
        } catch {
          /* 忽略不可读文件 */
        }
      }
    }
  }
  walk(dir)
  return out
}

function findSkill(skillName: string, skillsDir?: string): Skill | null {
  const dir = skillsDir || getSkillsDir()
  if (!fs.existsSync(dir)) return null
  const skills = loadSkillsFromDir(dir)
  return (
    skills.find((s) => s.name === skillName) ||
    skills.find((s) => path.basename(s.sourceDir || '') === skillName) ||
    null
  )
}

function condenseDeterministic(
  skill: Skill,
  materialNames: string[],
  maxChars: number
): string {
  const header = `# 内化专家：${skill.name}\n\n${skill.description}`.trim()
  const footer = materialNames.length
    ? `\n\n内化训练资料：${materialNames.slice(0, 24).join('、')}`
    : ''
  const full = stripSkillRouting(String(skill.instructions || '')).trim()
  if (!full) return (header + footer).slice(0, maxChars)

  const totalBudget = maxChars - header.length - footer.length - 16
  if (full.length <= totalBudget) return `${header}\n\n${full}${footer}`.slice(0, maxChars)

  // 按 markdown 二~六级标题切块；无标题则按空行段落切块
  let chunks = full
    .split(/\n(?=#{2,6}\s)/)
    .map((s) => s.trim())
    .filter(Boolean)
  if (chunks.length <= 1) {
    chunks = full
      .split(/\n{2,}/)
      .map((s) => s.trim())
      .filter(Boolean)
  }
  const priorityWords = [
    '铁规则',
    '核心',
    '原则',
    '必须',
    '禁止',
    '不得',
    '流程',
    '步骤',
    '检查',
    '清单',
    '注意',
    '交付',
    '输出',
    '标准',
    '模板',
    '常见',
    '错误',
    '判断',
    '要求',
    '规范',
    '话术',
    '框架',
  ]
  const scored = chunks.map((text, index) => {
    const heading = (text.split('\n')[0] || '').trim()
    let score = priorityWords.reduce((acc, w) => acc + (heading.includes(w) ? 12 : 0), 0)
    score += priorityWords.reduce((acc, w) => acc + Math.min(4, text.split(w).length - 1), 0)
    if (index === 0) score += 20
    return { index, text, score }
  })
  scored.sort((a, b) => b.score - a.score || a.index - b.index)
  const picked: Array<{ index: number; text: string }> = []
  let used = 0
  for (const c of scored) {
    if (used >= totalBudget) break
    const room = totalBudget - used
    const text = c.text.length <= room ? c.text : c.text.slice(0, Math.max(0, room - 1)) + '…'
    if (!text.trim()) continue
    picked.push({ index: c.index, text })
    used += text.length + 2
  }
  picked.sort((a, b) => a.index - b.index)
  const body = picked.map((p) => p.text).join('\n\n')
  return `${header}\n\n${body}${footer}`.slice(0, maxChars)
}

/**
 * 内化纪律：去掉"先加载/调用某个 skill"之类的路由指令。
 * 技能手册里的这类条目在内化后没有意义（专家没有"技能清单"可查），留着只会诱导模型去调用
 * skill_* 工具、重新依赖外部技能。
 */
function stripSkillRouting(text: string): string {
  const kept = String(text)
    .split('\n')
    .filter(
      (line) =>
        !/(加载|调用|激活|启用|查阅|查看|阅读|读取|执行|遵循|使用).{0,24}(skill|技能)/i.test(line) &&
        !/skill_[a-z0-9_-]+/i.test(line) &&
        !/skills\//i.test(line) &&
        !/<skill>/i.test(line)
    )
  return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

async function runExpertLLM(
  llmCfg: ExpertLLMConfig | undefined,
  system: string,
  user: string,
  maxChars: number
): Promise<string> {
  if (!llmCfg || !llmCfg.provider || !llmCfg.model) return ''
  try {
    const llm = getLLM({
      provider: llmCfg.provider,
      base_url: llmCfg.base_url,
      api_key: llmCfg.api_key,
      model: llmCfg.model,
      temperature: llmCfg.temperature ?? 0.2,
      max_tokens: llmCfg.max_tokens ?? Math.min(8192, Math.max(1024, Math.ceil(maxChars * 0.8))),
    })
    let out = ''
    for await (const evt of llm.astream([
      { role: 'system', content: system },
      { role: 'user', content: user },
    ])) {
      if (evt.type === 'token') out += evt.content
    }
    out = out
      .replace(/^```(?:markdown|md)?\s*\n/i, '')
      .replace(/\n```\s*$/, '')
      .trim()
    if (!out) return ''
    return out.length > maxChars ? out.slice(0, maxChars) : out
  } catch {
    return ''
  }
}

async function distillWithLLM(
  skill: Skill,
  materials: Array<{ name: string; text: string }>,
  llm: ExpertLLMConfig | undefined,
  maxChars: number
): Promise<string> {
  if (!llm || !llm.provider || !llm.model) return ''
  const source = String(skill.instructions || '').slice(0, MAX_LLM_SOURCE_CHARS)
  const refs = materials
    .map((m) => `### ${m.name}\n${m.text}`)
    .join('\n\n')
    .slice(0, MAX_LLM_SOURCE_CHARS)
  const system =
    '你是专家训练师。你的任务是把一份技能资料蒸馏成可直接注入专家系统提示的「内化手册」。' +
    '要求：1) 用第二人称“你”，写成专家本能；2) 保留所有可执行规则、步骤、判断标准、输出格式与禁忌，删除寒暄、重复与泛泛而谈；' +
    '3) 不出现“调用技能/加载技能/查阅手册/学习技能”等字样，也不要提及工具名 skill_*；' +
    '4) 结构清晰（短标题 + 要点），信息密度高；5) 只输出 markdown 正文，不要解释。'
  const user =
    `技能名：${skill.name}\n技能描述：${skill.description}\n\n` +
    `【技能正文（训练材料）】\n${source}\n\n【参考资料】\n${refs || '（无）'}\n\n` +
    `请输出内化手册，严格不超过 ${maxChars} 个字符。`
  return runExpertLLM(llm, system, user, maxChars)
}

/**
 * 把技能内化为专家（compile）：
 * - 有完整 LLM 配置且 useLLM !== false 时用 LLM 蒸馏，失败自动回退确定性压缩
 * - 相同内容重复编译不产生无意义版本；内容变化时 version+1 并入 history
 */
export async function compileExpertFromSkill(
  skillName: string,
  opts: CompileOptions = {}
): Promise<ExpertProfile> {
  const skill = findSkill(skillName, opts.skillsDir)
  if (!skill) throw new Error(`未找到技能：${skillName}`)
  const maxChars = clampMaxChars(opts.maxChars)
  const materials = collectMaterials(skill)
  const materialNames = materials.map((m) => m.name)

  let prompt = ''
  let promptNote = opts.note || ''
  if (opts.useLLM !== false) {
    prompt = await distillWithLLM(skill, materials, opts.llm, maxChars)
    if (prompt) promptNote = promptNote || 'llm-distill'
  }
  if (!prompt) {
    prompt = condenseDeterministic(skill, materialNames, maxChars)
    promptNote = promptNote || 'deterministic-condense'
  }
  prompt = stripSkillRouting(prompt)
  if (!prompt.trim()) {
    prompt = `# 内化专家：${skill.name}\n\n${skill.description || skill.name}`.slice(0, maxChars)
  }

  const id = sanitizeExpertId(skill.name)
  const existing = getExpert(id)
  const now = new Date().toISOString()

  if (existing && existing.prompt === prompt) {
    const refreshed: ExpertProfile = {
      ...existing,
      name: skill.name,
      description: skill.description,
      sourceSkill: skill.name,
      referenceIndex: materialNames,
      allowedTools: skill.tools,
      triggers: skill.triggers,
      model: skill.model || existing.model,
      updatedAt: now,
    }
    saveExpert(refreshed)
    return refreshed
  }

  const profile: ExpertProfile = {
    id,
    name: skill.name,
    description: skill.description,
    prompt,
    version: existing ? existing.version + 1 : 1,
    sourceSkill: skill.name,
    referenceIndex: materialNames,
    allowedTools: skill.tools,
    triggers: skill.triggers,
    model: skill.model || undefined,
    createdAt: existing?.createdAt || now,
    updatedAt: now,
    promptNote,
    history: existing
      ? [
          ...existing.history,
          {
            version: existing.version,
            at: existing.updatedAt,
            note: existing.promptNote,
            prompt: existing.prompt,
          },
        ].slice(-MAX_HISTORY)
      : [],
  }
  saveExpert(profile)
  return profile
}

/**
 * 用最近对话/用户补充经验迭代专家手册（一步一步养专家）：
 * 保留有效部分 + 吸收本次暴露的经验/纠偏，产出新版本；旧版进 history 可回滚。
 */
export async function refineExpert(
  expertId: string,
  opts: RefineOptions = {}
): Promise<ExpertProfile> {
  const expert = getExpert(expertId)
  if (!expert) throw new Error(`未找到专家：${expertId}`)
  if (!opts.llm || !opts.llm.provider || !opts.llm.model) {
    throw new Error('进化专家需要完整的 LLM 配置（provider/model）')
  }
  const maxChars = clampMaxChars(opts.maxChars ?? Math.max(DEFAULT_EXPERT_MAX_CHARS, expert.prompt.length))
  const feedback: string[] = []
  if (opts.notes && opts.notes.trim()) {
    feedback.push(`【用户补充经验/纠偏】\n${opts.notes.trim()}`)
  }
  if (opts.sessionId) {
    try {
      const msgs = loadMessages(opts.sessionId)
      const recent = msgs
        .slice(-16)
        .map((m) => `[${m.role}] ${String(m.content || '').slice(0, 1500)}`)
        .join('\n')
      if (recent) feedback.push(`【最近对话记录】\n${recent.slice(0, 16000)}`)
    } catch {
      /* 读不到会话不影响 notes 路径 */
    }
  }
  if (!feedback.length) throw new Error('缺少用于进化的材料（notes 或 session_id）')

  const system =
    '你是专家训练师，负责迭代一份已经内化的专家手册。' +
    '请把本次反馈/对话中暴露出的有效经验吸收进手册：保留原有有效规则，修正错误或缺失的判断标准，删除被证明无效或重复的内容；' +
    '用第二人称“你”，不出现“调用技能/加载技能/查阅手册”等字样，不提及工具名 skill_*；只输出完整新版 markdown 手册，不要解释。'
  const user =
    `专家：${expert.name}\n当前手册（v${expert.version}，共 ${expert.prompt.length} 字）：\n${expert.prompt}\n\n` +
    `${feedback.join('\n\n')}\n\n` +
    `请输出完整新版内化手册，严格不超过 ${maxChars} 个字符。`
  const nextPrompt = stripSkillRouting(await runExpertLLM(opts.llm, system, user, maxChars))
  if (!nextPrompt) throw new Error('LLM 未返回可用的内化手册')
  if (nextPrompt === expert.prompt) return expert

  const now = new Date().toISOString()
  const note =
    opts.note ||
    (opts.notes && opts.notes.trim()
      ? `refine: ${opts.notes.trim().slice(0, 80)}`
      : `refine from session ${opts.sessionId}`);
  const profile: ExpertProfile = {
    ...expert,
    prompt: nextPrompt,
    version: expert.version + 1,
    updatedAt: now,
    promptNote: note,
    history: [
      ...expert.history,
      {
        version: expert.version,
        at: expert.updatedAt,
        note: expert.promptNote,
        prompt: expert.prompt,
      },
    ].slice(-MAX_HISTORY),
  }
  saveExpert(profile)
  return profile
}

/** 回滚到历史版本（生成一个新版本，便于继续向前演进） */
export function rollbackExpert(expertId: string, targetVersion: number): ExpertProfile {
  const expert = getExpert(expertId)
  if (!expert) throw new Error(`未找到专家：${expertId}`)
  const entry = expert.history.find((h) => h.version === targetVersion)
  if (!entry) throw new Error(`未找到历史版本：v${targetVersion}`)
  const now = new Date().toISOString()
  const profile: ExpertProfile = {
    ...expert,
    prompt: stripSkillRouting(entry.prompt),
    version: expert.version + 1,
    updatedAt: now,
    promptNote: `rollback to v${targetVersion}`,
    history: [
      ...expert.history,
      {
        version: expert.version,
        at: expert.updatedAt,
        note: expert.promptNote,
        prompt: expert.prompt,
      },
    ].slice(-MAX_HISTORY),
  }
  saveExpert(profile)
  return profile
}
