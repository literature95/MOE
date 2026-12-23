// 专家内核补充层：llm-wiki 协作层 + skills 技能补充 = 完整专家
// 边界清晰：
//   - MoE.md（schema 核心规则与操作手册）是主规则，优先级最高；
//   - 挂载的补充技能登记在 schema/skills.json（仅人工可改，属于 schema 层配置）；
//   - 运行时把技能正文剥离「先加载技能/调用 skill_*」路由指令、限量截取后作为「技能补充」段注入，
//     不开启 skill_* 工具、不按 triggers 自动叠加，避免上下文膨胀；
//   - 也可把技能原文一键导入 sources/ 不可变证据并生成 notes/ 待审笔记，进入 llm-wiki 沉淀闭环。
import path from 'path'
import { writeJson } from '../store/io'
import { loadAllSkills, type Skill } from '../skills/manager'
import { appendExpertAudit, stripSkillRouting } from './governance'
import { getExpertDir, readExpertProfile, readExpertSupplementSkills, readSource, slugifyWiki } from './wiki'
import { ingestExpertRaw } from './wiki-workflows'

type SkillLike = Pick<Skill, 'name' | 'description' | 'instructions'>

const MAX_ATTACHED_SKILLS = 6
const MAX_INJECTED_SKILLS = 3
const MAX_CHARS_PER_SKILL = 1400

function cleanSkillInstructions(text: string): string {
  return stripSkillRouting(String(text || '')).trim()
}

/** 人工设置专家挂载的补充技能清单（校验技能真实存在、去重、上限 6 个），写 schema/skills.json */
export function validateAndWriteSupplementSkills(
  expertId: string,
  names: string[],
  available?: SkillLike[]
): string[] {
  if (!readExpertProfile(expertId)) throw new Error(`未找到专家：${expertId}`)
  const all = available || loadAllSkills()
  const known = new Set(all.map((s) => s.name))
  const skills: string[] = []
  for (const raw of names || []) {
    const n = String(raw || '').trim()
    if (!n || !known.has(n) || skills.includes(n)) continue
    skills.push(n)
    if (skills.length >= MAX_ATTACHED_SKILLS) break
  }
  writeJson(path.join(getExpertDir(expertId), 'schema', 'skills.json'), {
    version: 1,
    updatedAt: new Date().toISOString(),
    skills,
  })
  appendExpertAudit(expertId, {
    actor: 'human',
    action: 'skills:supplement',
    detail: skills.length ? `更新补充技能清单：${skills.join('、')}` : '清空补充技能清单',
  })
  return skills
}

/**
 * 构造注入系统提示的「技能补充」段（位于 MoE.md 之后、ERM 检索知识之前）。
 * 优先级低于 MoE.md；最多取前 maxSkills（默认 3）个技能，每个截取 maxCharsPerSkill（默认 1400）字。
 */
export function buildExpertSkillSupplement(
  expertId: string,
  opts?: { skills?: SkillLike[]; maxSkills?: number; maxCharsPerSkill?: number }
): string {
  const names = readExpertSupplementSkills(expertId)
  if (!names.length) return ''
  try {
    const all = opts?.skills || loadAllSkills()
    const byName = new Map(all.map((s) => [s.name, s]))
    const limit = opts?.maxSkills ?? MAX_INJECTED_SKILLS
    const charLimit = opts?.maxCharsPerSkill ?? MAX_CHARS_PER_SKILL
    const blocks: string[] = []
    for (const name of names.slice(0, Math.max(1, limit))) {
      const s = byName.get(name)
      if (!s) continue
      const body = cleanSkillInstructions(s.instructions)
      const excerpt = body.length > charLimit ? body.slice(0, charLimit) + '\n…（技能正文已按预算截断）' : body
      blocks.push(`### 补充技能：${s.name}\n${s.description || ''}\n\n${excerpt}`.trim())
    }
    if (!blocks.length) return ''
    return (
      '\n\n## 技能补充（已挂载的外部技能能力补充，作为规则与知识的补充参考；与上方核心手册冲突时一律以核心手册 MoE.md 为准）\n' +
      blocks.join('\n\n')
    )
  } catch {
    return ''
  }
}

/** 把补充技能原文导入不可变 sources/ 并生成 notes/ 待审笔记（同内容同路径已存在时跳过，避免重复导入） */
export async function importSupplementSkillSources(
  expertId: string,
  names: string[],
  available?: SkillLike[]
): Promise<{ sourcePaths: string[]; notePaths: string[] }> {
  const all = available || loadAllSkills()
  const byName = new Map(all.map((s) => [s.name, s]))
  const sourcePaths: string[] = []
  const notePaths: string[] = []
  for (const name of names) {
    const s = byName.get(name)
    if (!s) continue
    const baseSlug = slugifyWiki(`skill-${name}`) || name.replace(/[^a-zA-Z0-9_-]/g, '-')
    const filename = `${baseSlug}.md`
    const content = `# ${s.name}\n\n${s.description || ''}\n\n${s.instructions || ''}`.trim() + '\n'
    const expectedRel = `sources/${filename}`
    if (readSource(expertId, expectedRel) === content) {
      sourcePaths.push(expectedRel)
      continue
    }
    const r = await ingestExpertRaw(expertId, { name: filename, content, useLLM: false })
    sourcePaths.push(r.sourcePath)
    for (const n of r.notes) notePaths.push(n.path)
  }
  return { sourcePaths, notePaths }
}
