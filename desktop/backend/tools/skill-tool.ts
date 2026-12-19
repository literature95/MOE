// T1.6 技能模型主动调用：CC SkillTool 模式
// 每个技能 → skill_<name> 工具：只暴露 frontmatter 摘要（description），调用时 fork 子代理执行
// T2.4 重构：子代理走统一 runForkedAgent 底座——工具集全量透传（cache-safe 不裁剪），
// allowed-tools 声明白名单 + skill_* 递归防护改为运行时拒绝（beforeToolCall），而非从 prompt 移除
// LLM 配置由主会话在开流前通过 setSkillLLMConfig 注入（chat/agent 链路共用）
import fs from 'fs'
import { loadSkillsFromDir, loadAllSkills } from '../skills/manager'
import type { Skill } from '../skills/manager'
import { ALL_TOOLS, getAllTools, registerTool, unregisterTool } from './registry'
import type { ToolDef } from './workspace'
import { getSkillsDir, getUserSkillsDir } from '../paths'
import { runForkedAgent } from '../forked-agent'

export interface SkillLLMConfig {
  provider?: string
  base_url?: string
  api_key?: string
  model?: string
  temperature?: number
  max_tokens?: number
}

let _llmCfg: SkillLLMConfig | null = null

/** 主会话开流前注入 LLM 配置，技能子代理 fork 时复用（同一 provider/api_key/model 族） */
export function setSkillLLMConfig(cfg: SkillLLMConfig | null): void {
  _llmCfg = cfg
}

export function getSkillLLMConfig(): SkillLLMConfig | null {
  return _llmCfg
}

interface DirCache {
  mtimeMs: number
  tools: ToolDef[]
}

const _cache = new Map<string, DirCache>()
// 按目录记录已注册的技能工具名（换目录/删除技能时只卸载对应目录的注册，互不干扰）
const _registeredByDir = new Map<string, Set<string>>()

function _sanitizeToolName(name: string): string {
  // OpenAI function name: ^[a-zA-Z0-9_-]{1,64}$（不含点号，不能以 _- 开头结尾，不能连续 _-）
  let s = name.replace(/[^A-Za-z0-9_-]/g, '_')
  // 合并连续 _/- 为单个
  s = s.replace(/[_-]{2,}/g, '_')
  // 去除开头结尾的 _/-
  s = s.replace(/^[_-]+|[_-]+$/g, '')
  return s.slice(0, 48) || 'unnamed'
}

// 技能 → 工具：描述只含 frontmatter 摘要；invoke 时 fork 子代理（全文 + 运行时拒绝式授权）
function makeSkillTool(s: Skill): ToolDef {
  const available = new Set(ALL_TOOLS.map((t) => t.name))
  // T2.4 allowed-tools 声明：保留有效工具名（不含 skill_* 与不存在的）作为运行时白名单
  const allowed = s.tools.filter((n) => !n.startsWith('skill_') && available.has(n))
  return {
    name: `skill_${_sanitizeToolName(s.name)}`,
    description: `技能「${s.name}」：${s.description}。需要执行该技能时调用它。`,
    parameters: {
      type: 'object',
      properties: {
        task: { type: 'string', description: '要交给该技能完成的具体任务' },
        reason: { type: 'string', description: '为什么调用该技能（可选）' },
      },
      required: ['task'],
    },
    category: 'skill',
    validateInput: (args) => (!String(args.task || '').trim() ? 'missing task parameter' : null),
    invoke: async (args) => {
      const task = String(args.task || '').trim()
      const llm = _llmCfg
      if (!llm) return 'Error: 技能执行需要 LLM 配置（主会话尚未就绪）'
      const model = s.model || llm.model
      if (!llm.provider || !model) return 'Error: 技能执行需要完整的 LLM 配置（provider/model）'
      const systemPrompt = `你是技能「${s.name}」的执行子代理。严格按照以下技能说明完成任务。\n\n===== 技能说明全文 =====\n${s.instructions}\n=======================\n完成任务后，用简洁的中文总结做了什么、结果如何。`
      // T2.4 统一底座：tools 全量透传（与主会话一致保 prompt cache），
      // allowed 白名单 + skill_* 前缀 + 危险命令/越界 由 beforeToolCall 运行时拒绝
      try {
        const msgs = await runForkedAgent(
          {
            systemPrompt,
            llm: { ...llm, provider: llm.provider!, model },
            tools: getAllTools(),
            allowedToolNames: allowed.length ? allowed : undefined,
            excludedToolPrefixes: ['skill_'],
            maxTurns: 8,
          },
          `请执行主代理交给你的任务：\n${task}`
        )
        const last = [...msgs].reverse().find((m) => m.role === 'assistant')
        const content = last?.content || '(子代理无输出)'
        return `[技能「${s.name}」执行完成]\n${content}`
      } catch (e) {
        return `Error: 技能「${s.name}」执行失败: ${(e as Error).message}`
      }
    },
  }
}

/**
 * 技能工具懒同步：目录 mtime 未变直接返回（零开销）；变化则重建注册表。
 * force=true 强制重建（测试恢复真实目录用）。
 */
export function syncSkillTools(dir?: string, force = false): void {
  const d = dir ?? `${getSkillsDir()}|${getUserSkillsDir()}`
  let mtime = 0
  if (dir) {
    try {
      mtime = fs.statSync(dir).mtimeMs
    } catch {
      mtime = 0
    }
  } else {
    // 合并目录：取内置目录、用户目录及其一级技能子目录的最大 mtime（SKILL.md 修改会刷新子目录 mtime）
    for (const root of [getSkillsDir(), getUserSkillsDir()]) {
      try {
        mtime = Math.max(mtime, fs.statSync(root).mtimeMs)
        for (const e of fs.readdirSync(root, { withFileTypes: true })) {
          if (!e.isDirectory()) continue
          try {
            mtime = Math.max(mtime, fs.statSync(`${root}/${e.name}`).mtimeMs)
          } catch {
            /* 忽略 */
          }
        }
      } catch {
        /* 目录不存在 */
      }
    }
  }
  const cached = _cache.get(d)
  if (!force && cached && cached.mtimeMs === mtime) return
  const tools = (dir ? loadSkillsFromDir(dir) : loadAllSkills()).map(makeSkillTool)
  _cache.set(d, { mtimeMs: mtime, tools })
  // 卸载本目录上次注册的技能工具（仅本目录，不影响其他目录的注册）
  const prev = _registeredByDir.get(d)
  if (prev) {
    for (const name of prev) unregisterTool(name)
  }
  const now = new Set<string>()
  for (const t of tools) {
    registerTool(t)
    now.add(t.name)
  }
  _registeredByDir.set(d, now)
}

// 测试辅助：当前目录缓存的技能工具（不触发重扫）
export function getCachedSkillTools(dir: string): ToolDef[] {
  return _cache.get(dir)?.tools ?? []
}
