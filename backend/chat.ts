// streamChat 核心：复刻 backend/server.py:276-349 的 event_gen 逻辑
// 零框架：调用 llm.js 的 astream，yield ChatEvent 给 HTTP/IPC 层
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { getLLM } from './models/llm'
import type { LLMMessage, ToolDef } from './models/llm'
import { recordUsage } from './models/usage'
import { loadSkillsFromDir, matchTriggers, buildSystemPrompt } from './skills/manager'
import type { Skill } from './skills/manager'
import { saveMessages, loadMessages } from './store/memory'
import type { ChatMessage } from './store/memory'
import { setWorkspace, WORKSPACE_TOOLS, executeToolCall } from './tools/workspace'

interface ChatConfig {
  provider?: string
  base_url?: string
  api_key?: string
  model?: string
  temperature?: number
  workspace?: string
  active_skills?: string[]
  system_prompt?: string
  memory_mode?: string
  memory_turns?: number
  [key: string]: unknown
}

type ChatEvent =
  | { type: 'session'; session_id: string }
  | { type: 'token'; content: string }
  | { type: 'tool_start'; name: string; args: Record<string, unknown> }
  | { type: 'tool_end'; name: string; result: string; ok: boolean }
  | { type: 'choices'; choices: unknown[] }
  | { type: 'done' }
  | { type: 'error'; message: string }

interface ToolCall {
  id: string
  name: string
  args: Record<string, unknown>
}

/**
 * 解析 @file:xxx 引用，注入文件内容。复刻 server.py:261-274
 */
async function resolveContextRefs(text: string, workspace: string): Promise<string> {
  if (!workspace) return text
  const pattern = /@file:([^\s]+)/g
  const refs = [...text.matchAll(pattern)]
  let result = text
  for (const ref of refs) {
    const relPath = ref[1]
    const root = path.resolve(workspace)
    const fullPath = path.resolve(root, relPath)
    // 越界保护
    if (fullPath !== root && !fullPath.startsWith(root + path.sep)) {
      result = result.replace(`@file:${relPath}`, `[${relPath}] (文件不在工作区内)`)
      continue
    }
    try {
      if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
        const content = fs.readFileSync(fullPath, 'utf-8')
        result = result.replace(`@file:${relPath}`, `[${relPath}]\n${content}`)
      } else {
        result = result.replace(`@file:${relPath}`, `[${relPath}] (文件不存在)`)
      }
    } catch (_e) {
      result = result.replace(`@file:${relPath}`, `[${relPath}] (无法读取)`)
    }
  }
  return result
}

/**
 * 从回复文本中提取 ```choices``` 块。复刻 server.py:633-640
 */
function extractChoices(text: string): unknown[] | null {
  const match = text.match(/```choices\n([\s\S]*?)\n```/)
  if (match) {
    try {
      return JSON.parse(match[1])
    } catch (_e) {
      return null
    }
  }
  return null
}

/**
 * 获取项目根目录下的 skills/ 路径
 */
function _getRootSkillsDir(): string {
  // chat.ts 在 backend/，项目根是其上级
  return path.join(__dirname, '..', 'skills')
}

/**
 * 流式聊天核心。复刻 server.py:199-351 的 chat 路由 + event_gen。
 */
async function* streamChat(
  message: string,
  sessionId: string,
  config: ChatConfig
): AsyncGenerator<ChatEvent> {
  const customPrompt = config.system_prompt || ''
  const activeSkillNames = config.active_skills || []

  // 加载技能 + 匹配 triggers
  const rootSkills = _getRootSkillsDir()
  const allSkills: Skill[] = fs.existsSync(rootSkills) ? loadSkillsFromDir(rootSkills) : []
  const autoActivated = matchTriggers(message, allSkills)
  const mergedNames = [...new Set([...activeSkillNames, ...autoActivated])]
  const activeSkills = allSkills.filter((s) => mergedNames.includes(s.name))

  if (autoActivated.length) {
    for (const s of allSkills) {
      if (autoActivated.includes(s.name)) {
        const matchedKw = s.triggers.filter((t) => t && message.toLowerCase().includes(t.toLowerCase()))
        console.log(`[skill] activated: ${s.name} | trigger: ${matchedKw} | inject_len: ${s.instructions.length}`)
      }
    }
  } else if (activeSkillNames.length) {
    console.log(`[skill] manual activation: ${activeSkillNames}`)
  } else {
    console.log('[skill] no activation')
  }

  // 技能 model 覆盖
  let modelOverride: string | null = null
  for (const s of activeSkills) {
    if (s.model) {
      modelOverride = s.model
      console.log(`[skill] model override: ${s.model} (from ${s.name})`)
      break
    }
  }

  const systemPrompt = buildSystemPrompt(customPrompt, activeSkills)

  const workspace = config.workspace || ''
  let workspaceTools: typeof WORKSPACE_TOOLS | null = null
  let workspaceToolDesc = ''
  if (workspace) {
    setWorkspace(workspace)
    workspaceTools = WORKSPACE_TOOLS
    workspaceToolDesc = workspaceTools
      .map((t) => `- \`${t.name}\`: ${t.description}`)
      .join('\n')
  }

  const memoryMode = config.memory_mode || 'off'
  // 前端发空 sessionId 时用 UUID 兜底（避免落盘成 sessions/.json 孤儿会话）
  const finalSessionId = sessionId || crypto.randomUUID()

  let history: ChatMessage[] = []
  if (memoryMode !== 'off') {
    history = loadMessages(finalSessionId)
  }

  // 构造 LLM config（技能 model 覆盖优先）
  const llmConfig = {
    provider: config.provider || 'openai',
    base_url: config.base_url || '',
    api_key: config.api_key || '',
    model: modelOverride || config.model || '',
    temperature: config.temperature ?? 0.7,
  }
  const llm = getLLM(llmConfig)

  let assistantReply = ''

  try {
    // 回传实际使用的 sessionId（防御纵深：前端发空时后端兜底生成的 UUID）
    yield { type: 'session', session_id: finalSessionId }

    const resolvedMessage = workspace ? await resolveContextRefs(message, workspace) : message
    // 拼接 workspace 工具描述到 system prompt
    const finalSystemPrompt = workspace
      ? systemPrompt +
        `\n\n当前工作空间：${workspace}\n你可以使用以下文件工具操作工作空间内的文件：\n${workspaceToolDesc}\n文件路径使用相对于工作空间根的路径。`
      : systemPrompt

    const messages: LLMMessage[] = [
      { role: 'system', content: finalSystemPrompt },
      ...history.map((m) => m as LLMMessage),
      { role: 'user', content: resolvedMessage },
    ]

    for (let iteration = 0; iteration < 10; iteration++) {
      let fullContent = ''
      let toolCalls: ToolCall[] = []

      for await (const event of llm.astream(messages, (workspaceTools as unknown as ToolDef[]) || undefined)) {
        if (event.type === 'token') {
          fullContent += event.content
          assistantReply += event.content
          yield { type: 'token', content: event.content }
        } else if (event.type === 'complete') {
          fullContent = event.content || fullContent
          toolCalls = event.tool_calls || []
        }
      }

      if (!toolCalls.length) break

      // 追加 assistant message（含 tool_calls，OpenAI 格式；Anthropic 由 llm.js 内部转换）
      messages.push({
        role: 'assistant',
        content: fullContent,
        tool_calls: toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: { name: tc.name, arguments: JSON.stringify(tc.args) },
        })),
      })

      for (const tc of toolCalls) {
        yield { type: 'tool_start', name: tc.name, args: tc.args }
        const [result, ok] = executeToolCall({ name: tc.name, args: tc.args })
        const preview = result.length <= 800 ? result : result.slice(0, 800) + '\n...(已截断)'
        yield { type: 'tool_end', name: tc.name, result: preview, ok }
        messages.push({
          role: 'tool',
          content: result,
          tool_call_id: tc.id,
        })
      }
    }

    // 保存记忆
    if (memoryMode !== 'off' && assistantReply) {
      const allMsgs: ChatMessage[] = [
        ...history,
        { role: 'user', content: message },
        { role: 'assistant', content: assistantReply },
      ]
      saveMessages(finalSessionId, allMsgs)
    }

    // 用量统计
    if (assistantReply) {
      recordUsage(
        llmConfig.model || 'unknown',
        llmConfig.provider || 'unknown',
        Math.floor(assistantReply.length / 2),
        Math.floor(message.length / 2),
        Math.floor(assistantReply.length / 2)
      )
    }

    // choices
    if (assistantReply) {
      const choices = extractChoices(assistantReply)
      if (choices) {
        yield { type: 'choices', choices }
      }
    }

    yield { type: 'done' }
  } catch (e) {
    console.error('[chat] error:', (e as Error).message)
    yield { type: 'error', message: String((e as Error).message || e) }
  }
}

export { streamChat, resolveContextRefs, extractChoices }
export type { ChatConfig, ChatEvent }
