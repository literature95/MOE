// 从真实对话历史积累 SFT 数据：只抽取干净的 user → assistant 轮次，
// 配 system = 咱们的内化专家，产出 LLaMA-Factory OpenAI messages 格式数据集。
// 策略：先跑 CPT 学小说文风，等对话与指令积累足够后再用这份数据做 SFT。
import fs from 'fs'
import path from 'path'
import { readSessionFile, sessionsDir } from '../store/session'
import { resolveExpertSystemPrompt, writeMessagesDataset, type MessagesSample } from './trainer'

export interface ChatPair {
  sessionId: string
  user: string
  assistant: string
}

export interface ChatCorpusStats {
  sessions: number
  pairs: number
  chars: number
  dir: string
}

export interface ChatCorpusOptions {
  dir?: string
  expertId?: string
  name?: string
  minAssistantChars?: number
  maxPairs?: number
}

export interface ChatCorpusResult {
  ok: boolean
  datasetName?: string
  datasetDir?: string
  dataPath?: string
  datasetInfoPath?: string
  pairs?: number
  chars?: number
  mode?: 'sft'
  system?: { expertId: string; name: string; prompt: string }
  sample?: MessagesSample
  error?: string
}

const CHOICES_RE = /```choices[\s\S]*?```/g

function clean(text: unknown): string {
  return String(text || '')
    .replace(CHOICES_RE, '')
    .replace(/\r\n?/g, '\n')
    .trim()
}

/** 从 ~/.moe/sessions 抽取真实 user → assistant 指令对 */
export function collectChatPairs(opts: ChatCorpusOptions = {}): ChatPair[] {
  const dir = opts.dir || sessionsDir()
  const minAssistant = Math.max(4, opts.minAssistantChars || 20)
  const maxPairs = Math.max(1, opts.maxPairs || 5000)
  if (!fs.existsSync(dir)) return []
  const out: ChatPair[] = []
  const files = fs.readdirSync(dir)
    .filter((f) => f.endsWith('.jsonl') || f.endsWith('.json'))
    .sort()
  for (const file of files) {
    const sessionId = file.replace(/\.(jsonl|json)$/, '')
    let messages: ReturnType<typeof readSessionFile>['turns'][number]['messages'] = []
    try {
      const sf = readSessionFile(sessionId, dir)
      for (const turn of sf.turns) {
        if (turn.messages && turn.messages.length) messages = turn.messages
      }
      if (sf.activeTurn?.messages?.length) messages = sf.activeTurn.messages
    } catch (_e) {
      continue
    }
    for (let i = 0; i < messages.length - 1; i++) {
      const m = messages[i]
      const a = messages[i + 1]
      if (m.role !== 'user' || a.role !== 'assistant') continue
      if (m.tool_calls?.length || m.tool_call_id || a.tool_calls?.length || a.tool_call_id) continue
      if (m.images?.length || a.images?.length) continue
      const user = clean(m.content)
      const assistant = clean(a.content)
      if (user.length < 2 || assistant.length < minAssistant || assistant.length > 20000) continue
      if (a.stopReason === 'error' || a.stopReason === 'aborted' || a.errorMessage) continue
      out.push({ sessionId, user, assistant })
      if (out.length >= maxPairs) return out
    }
  }
  return out
}

export function chatCorpusStats(dir?: string): ChatCorpusStats {
  const pairs = collectChatPairs({ dir })
  return {
    sessions: new Set(pairs.map((p) => p.sessionId)).size,
    pairs: pairs.length,
    chars: pairs.reduce((s, p) => s + p.user.length + p.assistant.length, 0),
    dir: dir || sessionsDir(),
  }
}

/** 把积累的真实对话导出为 LLaMA-Factory SFT messages 数据集 */
export function buildChatSftDataset(opts: ChatCorpusOptions = {}): ChatCorpusResult {
  const pairs = collectChatPairs(opts)
  if (!pairs.length) return { ok: false, error: '暂无可用的真实对话轮次（需 user → assistant 且回复足够长）' }
  const system = resolveExpertSystemPrompt(opts.expertId)
  const samples: MessagesSample[] = pairs.map((p) => ({
    messages: [
      { role: 'system', content: system.prompt },
      { role: 'user', content: p.user },
      { role: 'assistant', content: p.assistant },
    ],
  }))
  const name = opts.name || `moe_chat_sft_${new Date().toISOString().slice(0, 10).replace(/-/g, '')}`
  const written = writeMessagesDataset(name, samples)
  return {
    ok: true,
    datasetName: written.datasetName,
    datasetDir: written.datasetDir,
    dataPath: written.dataPath,
    datasetInfoPath: written.datasetInfoPath,
    pairs: pairs.length,
    chars: samples.reduce((s, x) => s + x.messages[1].content.length + x.messages[2].content.length, 0),
    mode: 'sft',
    system,
    sample: written.sample,
  }
}
