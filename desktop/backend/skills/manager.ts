// 技能加载与解析：照搬 backend/skills/manager.py + base.py
// 零依赖：内置简易 YAML frontmatter 解析（失败则回退正文 ## 段落解析）
import fs from 'fs'
import path from 'path'
import { getSkillsDir, getUserSkillsDir } from '../paths'

interface Skill {
  name: string
  description: string
  instructions: string
  tools: string[]
  triggers: string[]
  model: string
  /** 技能所在目录（SKILL.md 的父目录；专家内化时读取 references 训练材料用） */
  sourceDir?: string
}

const TOOL_ALIASES: Record<string, string> = {
  read: 'read_file',
  write: 'write_file',
  create: 'write_file',
  edit: 'edit_file',
  grep: 'grep',
  search: 'grep',
  list: 'list_files',
  glob: 'list_files',
  listfiles: 'list_files',
  bash: 'bash',
  webshell: 'bash',
  shell: 'bash',
  websearch: 'web_search',
  webfetch: 'web_fetch',
  web_fetch: 'web_fetch',
  web_search: 'web_search',
}

function _normalizeTool(name: string): string {
  const key = name.toLowerCase().replace(/[-_\s]/g, '')
  return TOOL_ALIASES[key] || name.toLowerCase()
}

/**
 * 简易 YAML frontmatter 解析（支持标量/内联数组/块数组/单层嵌套 dict）。
 * 解析失败返回 {}，让正文 ## 段落解析兜底。
 */
function _parseSimpleYaml(text: string): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  const lines = text.split('\n')
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim() || line.trim().startsWith('#')) {
      i++
      continue
    }
    const m = line.match(/^([\w-]+)\s*:\s*(.*)$/)
    if (!m) {
      i++
      continue
    }
    const key = m[1]
    const val = m[2].trim()
    if (/^[|>][-+]?$/.test(val)) {
      // YAML 块标量（description: | / >），聚合后续缩进行；| 保留换行，> 折叠为空格
      const fold = val.startsWith('>')
      const keepTrailing = val.endsWith('+')
      i++
      const block: string[] = []
      while (i < lines.length) {
        const l = lines[i]
        if (!l.trim()) {
          block.push('')
          i++
          continue
        }
        if (!l.startsWith(' ') && !l.startsWith('\t')) break
        block.push(l.trim())
        i++
      }
      while (block.length && block[block.length - 1] === '') block.pop()
      let text = fold ? block.join(' ').replace(/\s+/g, ' ').trim() : block.join('\n')
      if (!keepTrailing) text = text.trim()
      result[key] = text
    } else if (val) {
      result[key] = _parseScalar(val)
      i++
    } else {
      // 无值：可能是块数组或嵌套 dict
      i++
      const items: unknown[] = []
      const nested: Record<string, unknown> = {}
      let isNested = false
      let isArray = false
      while (i < lines.length) {
        const l = lines[i]
        if (!l.trim()) {
          i++
          continue
        }
        if (!l.startsWith(' ') && !l.startsWith('\t')) break
        const trimmed = l.trim()
        if (trimmed.startsWith('- ')) {
          isArray = true
          items.push(_parseScalar(trimmed.slice(2).trim()))
          i++
        } else if (trimmed === '-') {
          isArray = true
          items.push('')
          i++
        } else {
          const nm = trimmed.match(/^([\w-]+)\s*:\s*(.*)$/)
          if (nm) {
            isNested = true
            nested[nm[1]] = _parseScalar(nm[2].trim())
            i++
          } else {
            i++
          }
        }
      }
      if (isArray) result[key] = items
      else if (isNested) result[key] = nested
      else result[key] = ''
    }
  }
  return result
}

function _parseScalar(val: string): unknown {
  if (!val) return ''
  if (val.startsWith('[') && val.endsWith(']')) {
    try {
      return JSON.parse(val)
    } catch (_e) {
      return val
        .slice(1, -1)
        .split(',')
        .map((s) => s.trim().replace(/^["']|["']$/g, ''))
    }
  }
  if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
    return val.slice(1, -1)
  }
  return val
}

/**
 * 解析 frontmatter，返回 { meta, body }
 */
function _parseFrontmatter(content: string): { meta: Record<string, unknown>; body: string } {
  const match = content.match(/^---\s*\n([\s\S]*?)\n---\s*\n/)
  if (!match) return { meta: {}, body: content }
  try {
    const meta = _parseSimpleYaml(match[1])
    return { meta, body: content.slice(match[0].length) }
  } catch (_e) {
    return { meta: {}, body: content }
  }
}

function loadSkillsFromDir(skillsDir: string): Skill[] {
  const skills: Skill[] = []
  const base = skillsDir
  if (!fs.existsSync(base)) return skills
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(base, { withFileTypes: true })
  } catch (_e) {
    return skills
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const skillFile = path.join(base, entry.name, 'SKILL.md')
    if (!fs.existsSync(skillFile)) continue
    let content: string
    try {
      content = fs.readFileSync(skillFile, 'utf-8')
    } catch (_e) {
      continue
    }
    const { meta, body } = _parseFrontmatter(content)

    let name = (meta.name as string) || entry.name
    let desc = (meta.description as string) || ''

    let triggers: unknown = meta.triggers || []
    if (!Array.isArray(triggers) || triggers.length === 0) {
      const metaMetadata = meta.metadata as Record<string, unknown> | undefined
      const metaTrigger = metaMetadata?.trigger
      if (metaTrigger) {
        triggers = String(metaTrigger)
          .split('、')
          .map((t) => t.trim())
          .filter(Boolean)
      }
    }
    if (!Array.isArray(triggers) || triggers.length === 0) {
      let tags: unknown = meta.tags || []
      if (typeof tags === 'string') {
        tags = tags.split(',').map((t) => t.trim())
      }
      if (Array.isArray(tags)) {
        triggers = tags.map((t) => String(t).trim()).filter(Boolean)
      }
    }
    if (typeof triggers === 'string') {
      triggers = triggers.split(',').map((t) => t.trim())
    }
    if (Array.isArray(triggers)) {
      triggers = triggers.map((t) => String(t).trim()).filter(Boolean)
    } else {
      triggers = []
    }

    let tools: unknown = meta['allowed-tools'] || meta.tools || []
    if (typeof tools === 'string') {
      tools = tools.split(',').map((t) => t.trim())
    }
    if (Array.isArray(tools)) {
      tools = tools.map((t) => _normalizeTool(String(t).trim())).filter(Boolean)
    } else {
      tools = []
    }

    if (!desc) {
      const descMatch = body.match(/## description\n([\s\S]*?)(?=\n##|$)/)
      desc = descMatch ? descMatch[1].trim() : ''
    }

    const instrMatch = body.match(/## inject\n([\s\S]*?)(?=\n##|$)/)
    const instr = instrMatch ? instrMatch[1].trim() : body.trim()

    if (!(tools as string[]).length) {
      const toolsMatch = body.match(/## tools\n([\s\S]*?)(?=\n##|$)/)
      if (toolsMatch) {
        tools = toolsMatch[1]
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean)
          .map(_normalizeTool)
      }
    }

    if (!(triggers as string[]).length) {
      const triggersMatch = body.match(/## triggers\n([\s\S]*?)(?=\n##|$)/)
      triggers = triggersMatch
        ? triggersMatch[1]
            .split(',')
            .map((t) => t.trim())
            .filter(Boolean)
        : []
    }

    let model = (meta.model as string) || ''
    if (!model) {
      const modelMatch = body.match(/## model\n([\s\S]*?)(?=\n##|$)/)
      model = modelMatch ? modelMatch[1].trim() : ''
    }

    skills.push({
      name,
      description: desc,
      instructions: instr,
      tools: tools as string[],
      triggers: triggers as string[],
      model,
      sourceDir: path.join(base, entry.name),
    })
  }
  return skills
}

/** 合并加载内置技能目录 + 用户技能目录（用户目录同名技能覆盖内置） */
function loadAllSkills(bundledDir?: string, userDir?: string): Skill[] {
  const map = new Map<string, Skill>()
  for (const s of loadSkillsFromDir(bundledDir ?? getSkillsDir())) map.set(s.name, s)
  for (const s of loadSkillsFromDir(userDir ?? getUserSkillsDir())) map.set(s.name, s)
  return [...map.values()]
}

function matchTriggers(message: string, skills: Skill[]): string[] {
  const msg = message.toLowerCase()
  const matched: string[] = []
  for (const s of skills) {
    for (const t of s.triggers) {
      if (t.toLowerCase() && msg.includes(t.toLowerCase())) {
        matched.push(s.name)
        break
      }
    }
  }
  return matched
}

// T1.6 技能注入改造：系统提示只带 frontmatter 摘要（description），全文由 skill_<name> 工具调用时按需加载
function buildSystemPrompt(customPrompt: string, activeSkills: Skill[]): string {
  const parts = [customPrompt || '你是一个智能编程助手。']
  if (activeSkills && activeSkills.length) {
    parts.push('\n\n## 已激活能力')
    for (const s of activeSkills) {
      parts.push(`\n### ${s.name}\n${s.description}`)
    }
    parts.push('\n技能完整说明不在此展开：需要执行具体技能任务时，调用对应的 skill_<技能名> 工具并传入 task。')
  }
  parts.push(
    "\n当你认为有多个可行方案时，在回复末尾输出JSON：\n```choices\n[{\"id\":\"1\",\"icon\":\"🔐\",\"title\":\"方案名\",\"desc\":\"一句话说明\",\"time\":\"预估时间\"}]\n```\n"
  )
  return parts.join('\n')
}

/**
 * 专家模式系统提示：把内化手册直接作为专家本能注入（单一专家），
 * 不列技能清单、不引导调用 skill_* 工具，避免"什么都要去找 skills"与上下文膨胀。
 */
function buildExpertSystemPrompt(
  customPrompt: string,
  expert: { name: string; description?: string; prompt: string }
): string {
  const parts = [customPrompt || '你是一个智能助手。']
  parts.push(`\n\n## 内化专家：${expert.name}`)
  if (expert.description) parts.push(expert.description)
  parts.push(
    '\n以下是你已经内化的专业能力与工作准则。它们是你的本能，不是需要查用的外部技能：直接运用，不要提及“技能”“手册”“加载”“调用专家”等过程。'
  )
  parts.push(`\n${expert.prompt}`)
  parts.push(
    "\n\n当你认为有多个可行方案时，在回复末尾输出JSON：\n```choices\n[{\"id\":\"1\",\"icon\":\"🔐\",\"title\":\"方案名\",\"desc\":\"一句话说明\",\"time\":\"预估时间\"}]\n```\n"
  )
  return parts.join('\n')
}

export {
  loadSkillsFromDir,
  loadAllSkills,
  matchTriggers,
  buildSystemPrompt,
  buildExpertSystemPrompt,
  _parseFrontmatter,
  _parseSimpleYaml,
}
export type { Skill }
