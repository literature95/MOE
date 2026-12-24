// 按需构建专家（forge）：任务执行中「需要什么专家就构建什么专家」。
// 不必先有 SKILL.md，仅凭角色名 + 职责描述即可生成一份内化手册并持久化为专家。
// 从 manager.ts 拆出，避免单文件超过 800 行棘轮。
import {
  getExpert,
  saveExpert,
  sanitizeExpertId,
  clampMaxChars,
  stripSkillRouting,
  runExpertLLM,
  MAX_HISTORY,
  type ExpertProfile,
  type ExpertLLMConfig,
} from './manager'
import { writeSource } from './wiki'
import { appendExpertAudit } from './governance'
import { ensureMoeFoundation } from './foundation'

const FOUNDATION_CHARS = ensureMoeFoundation('').length

export interface ForgeOptions {
  name: string
  /** 这位专家要负责什么 / 具备什么能力；省略时以 name 作为角色 */
  role?: string
  /** 补充约束或输出规范 */
  constraints?: string
  llm?: ExpertLLMConfig
  useLLM?: boolean
  maxChars?: number
}

export async function forgeExpert(opts: ForgeOptions): Promise<ExpertProfile> {
  const name = String(opts.name || '').trim()
  if (!name) throw new Error('name required')
  const role = String(opts.role || '').trim() || name
  const maxChars = clampMaxChars(opts.maxChars)
  const domainMaxChars = Math.max(1000, maxChars - FOUNDATION_CHARS)
  let prompt = ''
  let promptNote = opts.useLLM === false ? 'deterministic-forge' : ''
  if (opts.useLLM !== false && opts.llm?.provider && opts.llm?.model) {
    const system =
      '你是专家训练师。根据给定的角色职责，直接撰写一份可注入系统提示的「内化手册」。' +
      '要求：1) 用第二人称“你”，写成专家本能与可执行准则；2) 覆盖职责范围内的核心流程、判断标准、输出规范与禁忌；' +
      '3) 不出现“技能/手册/加载/调用专家”等过程字样；4) 结构清晰（短标题 + 要点），信息密度高；5) 只输出 markdown 正文。'
    const user =
      `专家角色：${name}\n职责与能力：${role}\n` +
      (opts.constraints ? `补充约束：${opts.constraints}\n` : '') +
      `\n请输出内化手册，严格不超过 ${domainMaxChars} 个字符。`
    prompt = await runExpertLLM(opts.llm, system, user, domainMaxChars)
    if (prompt) promptNote = 'llm-forge'
  }
  if (!prompt) {
    const lines = [
      `# 内化专家：${name}`,
      '',
      `你的职责：${role}`,
      '',
      '## 工作准则',
      '- 围绕上述职责主动推进，先自检再交付，不把可自行解决的问题抛回给用户。',
      '- 输出结构化、可执行、可验证的结果，明确说明依据与边界。',
      '- 遇到确实需要账号/密钥/付费/真人拍板时才升级，并写清已试过什么、最小解决步骤。',
    ]
    if (opts.constraints) lines.push('', '## 补充约束', opts.constraints)
    prompt = stripSkillRouting(lines.join('\n')).slice(0, domainMaxChars)
    promptNote = promptNote || 'deterministic-forge'
  }
  prompt = stripSkillRouting(prompt)
  if (!prompt.trim()) prompt = `# 内化专家：${name}\n\n${role}`.slice(0, domainMaxChars)
  prompt = ensureMoeFoundation(prompt)

  const id = sanitizeExpertId(name)
  const existing = getExpert(id)
  if (existing?.reviewLock) {
    throw new Error('审核锁已开启：同名专家已被锁定，请先解锁或更换名称')
  }
  const now = new Date().toISOString()
  const profile: ExpertProfile = {
    id,
    name,
    description: role.slice(0, 300),
    prompt,
    version: existing ? existing.version + 1 : 1,
    sourceSkill: '',
    referenceIndex: [],
    allowedTools: [],
    triggers: [],
    createdAt: existing?.createdAt || now,
    updatedAt: now,
    promptNote,
    cases: existing?.cases,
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
  try {
    writeSource(id, 'role.md', `# ${name}\n\n${role}${opts.constraints ? `\n\n## 补充约束\n${opts.constraints}` : ''}`)
  } catch {
    /* 角色材料落盘失败不影响构建 */
  }
  appendExpertAudit(id, { actor: 'human', action: 'forge', detail: promptNote, version: profile.version })
  return profile
}
