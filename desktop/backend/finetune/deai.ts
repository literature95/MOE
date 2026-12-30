// 本地小说去 AI 味：Qwen3.5-4B-Novel-DeAI-v7.3（129.9MB F16 GGUF LoRA）
// 挂到本机 Qwen3.5-4B-Q4_K_M.gguf，配 Clean-Chunk 逐块重铸并原位还原空行排版。
// LoRA 文件未下载时给出明确占位提示与下载地址，不伪造推理结果。
import fs from 'fs'
import os from 'os'
import path from 'path'
import { portableRoot } from './environment'

export const DEAI_LORA_FILE = 'Qwen3.5-4B-Novel-DeAI-v7.3-lora-f16.gguf'
export const DEAI_DOWNLOAD_URL =
  'https://huggingface.co/soiyu/Gaibi-Qwen3.5-4B-DeAI-Humanizer-GGUF/resolve/main/' + DEAI_LORA_FILE
export const DEAI_MODEL_NAME = 'soiyu/Qwen3.5-4B-Novel-DeAI-v7.3'

/** 与官方 prompts/system_prompt_v73.txt 一致 */
export const DEAI_SYSTEM_PROMPT = `你是资深中文网文编辑，当前处于【深度去AI味】模式。请将下面的 AI 初稿彻底重铸为真实、自然、有人味的中文网文正文：
1. 无论原文是否包含明显 AI 套话，每一段都必须彻底重写语序、断句节奏、用词质感与对白口吻，严禁照抄原句或在后半段偷懒复用原文；尤其严禁逐句做同义词平替，也不许把短对白原样搬过去——必须重排分句顺序、拆合长短句节奏，并按真人说话习惯重铸每一轮对白的口吻（口癖、停顿、省略、抢话都算），相邻角色不能说的是同一种腔调。
2. 将大模型常见的套话（“不是A，而是B”否定排比、解释型破折号“——”、直白心理旁白“他知道/她觉得/感到一阵”、“仿佛/犹如”、段尾哲理升华）以及过于工整克制的 AI 书面短句与端着的对白，等量替换为有呼吸感、重动作神态与自然口语的真人网文表达，完整保留原文细节厚度。
3. 字数：常规场景总量维持在原文的 85%–105%，单段不得低于原文的 78%；只有整段塞满空洞心理旁白、排比套话或无信息复述的“重度注水墙”，才允许把废话删净、压到 60%–85%，但该段的人物、动作、对白与伏笔必须一个不丢；严禁为凑字数反复排比、绕圈解释或编造新内容。
4. 严守事实与排版红线：完整保留原文全部核心剧情、人物、因果、立场、数字与书名号《》，绝不编造新情节或重复复读；严格保留原文段落数、换行、空行与行首缩进。
只输出改写后的正文，不要任何解释、标题或思考过程。`

export interface DeaiChunk {
  index: number
  text: string
  separatorAfter: string
  charCount: number
}

export interface DeaiEnvironment {
  loraFile: string
  loraPath: string | null
  loraReady: boolean
  loraSizeMb: number | null
  downloadUrl: string
  baseGguf: string | null
  runtimeBinary: string | null
  loraCapable: boolean
  endpoint: string
  launchCommand: string
  params: { temperature: number; topP: number; minP: number; repeatPenalty: number }
  note: string
}

export interface DeaiRewriteOptions {
  text: string
  baseUrl?: string
  apiKey?: string
  model?: string
  backend?: 'llamacpp' | 'vllm' | 'openai'
  targetChars?: number
  maxChars?: number
  temperature?: number
  topP?: number
  repeatPenalty?: number
  onProgress?: (done: number, total: number, ratio: number) => void
}

export interface DeaiRewriteResult {
  ok: boolean
  text?: string
  chunks?: number
  chars?: number
  elapsedMs?: number
  error?: string
  hint?: string
}

/** 候选 LoRA 落盘位置：环境变量 > E:/moe-local/models > ~/.moe/models */
export function deaiLoraCandidates(): string[] {
  const root = portableRoot()
  const out = [
    process.env.MOE_DEAI_LORA_PATH,
    path.join(root, 'models', DEAI_LORA_FILE),
    path.join(root, DEAI_LORA_FILE),
    path.join(os.homedir(), '.moe', 'models', DEAI_LORA_FILE),
  ].filter((p): p is string => !!p)
  return Array.from(new Set(out.map((p) => path.resolve(p))))
}

export function findDeaiLora(): string | null {
  for (const p of deaiLoraCandidates()) {
    try {
      if (fs.existsSync(p) && fs.statSync(p).size > 1024 * 1024) return p
    } catch (_e) {
      continue
    }
  }
  return null
}

export function deaiEnvironment(opts: { baseGguf?: string | null; endpoint?: string } = {}): DeaiEnvironment {
  const root = portableRoot()
  const binary = path.join(root, 'llamacpp', 'llama-server.exe')
  const loraPath = findDeaiLora()
  const baseGguf = opts.baseGguf || path.join(root, 'models', 'Qwen3.5-4B-Q4_K_M.gguf')
  const endpoint = opts.endpoint || 'http://127.0.0.1:8080/v1'
  const launchCommand = [
    `"${binary}"`,
    `-m "${baseGguf}"`,
    loraPath ? `--lora "${loraPath}"` : `--lora "${path.join(root, 'models', DEAI_LORA_FILE)}"`,
    '-ngl 99 -c 4096',
    '--reasoning off --reasoning-budget 0',
    '--port 8080',
  ].join(' ')
  return {
    loraFile: DEAI_LORA_FILE,
    loraPath,
    loraReady: !!loraPath,
    loraSizeMb: loraPath ? +(fs.statSync(loraPath).size / (1024 * 1024)).toFixed(1) : null,
    downloadUrl: DEAI_DOWNLOAD_URL,
    baseGguf: fs.existsSync(baseGguf) ? baseGguf : null,
    runtimeBinary: fs.existsSync(binary) ? binary : null,
    loraCapable: fs.existsSync(binary),
    endpoint,
    launchCommand,
    params: { temperature: 0.62, topP: 0.9, minP: 0.0, repeatPenalty: 1.08 },
    note: loraPath
      ? '去 AI 味 LoRA 已就绪，启动 llama-server 时挂载即可逐块精修。'
      : `LoRA 尚未下载（约 130MB）。请下载 ${DEAI_LORA_FILE} 到 E:/moe-local/models/ 或设置 MOE_DEAI_LORA_PATH。`,
  }
}

export function countNonWs(text: string): number {
  let n = 0
  for (const ch of String(text || '')) if (!/\s/.test(ch)) n++
  return n
}

const SENTENCE_SPLIT_RE = /(?<=[。！？!?…”』】])/

function splitOversizedParagraph(para: string, maxChars: number): string[] {
  if (countNonWs(para) <= maxChars) return [para]
  const sentences = para.split(SENTENCE_SPLIT_RE).filter(Boolean)
  const parts: string[] = []
  let buf = ''
  for (const sent of sentences) {
    if (buf && countNonWs(buf + sent) > maxChars) {
      parts.push(buf)
      buf = sent
    } else buf += sent
  }
  if (buf) parts.push(buf)
  return parts.length ? parts : [para]
}

/** Clean-Chunk：按自然段切为 280–350 字独立块，保留分隔符以便原位还原 */
export function splitCleanChunks(
  text: string,
  targetChars = 320,
  maxChars = 380,
  minTailChars = 90
): DeaiChunk[] {
  const normalized = String(text || '').replace(/\r\n?/g, '\n').replace(/^\n+|\n+$/g, '')
  if (!normalized.trim()) return []
  const tokens = normalized.split(/(\n+)/)
  const paras: Array<[string, string]> = []
  for (let i = 0; i < tokens.length; i += 2) {
    const para = tokens[i]
    const sep = tokens[i + 1] || ''
    if (!para.trim()) continue
    const subs = splitOversizedParagraph(para, maxChars)
    subs.forEach((sub, idx) => paras.push([sub, idx === subs.length - 1 ? sep : '']))
  }
  const grouped: Array<{ items: Array<[string, string]>; len: number }> = []
  let items: Array<[string, string]> = []
  let len = 0
  for (const [para, sep] of paras) {
    const plen = countNonWs(para)
    if (
      items.length &&
      (len + plen > maxChars || (len >= targetChars && len + plen > targetChars + 35))
    ) {
      grouped.push({ items, len })
      items = [[para, sep]]
      len = plen
    } else {
      items.push([para, sep])
      len += plen
    }
  }
  if (items.length) {
    if (grouped.length && len < minTailChars && grouped[grouped.length - 1].len + len <= maxChars + 80) {
      const prev = grouped[grouped.length - 1]
      grouped[grouped.length - 1] = { items: [...prev.items, ...items], len: prev.len + len }
    } else grouped.push({ items, len })
  }
  return grouped.map((g, idx) => {
    const pieces: string[] = []
    g.items.forEach(([p, s], j) => {
      pieces.push(p)
      if (j < g.items.length - 1) pieces.push(s)
    })
    return {
      index: idx + 1,
      text: pieces.join(''),
      separatorAfter: idx < grouped.length - 1 ? g.items[g.items.length - 1][1] : '',
      charCount: g.len,
    }
  })
}

export function joinCleanChunks(chunks: DeaiChunk[], rewritten: string[]): string {
  if (chunks.length !== rewritten.length) throw new Error('chunks 与 rewritten 数量不一致')
  const out: string[] = []
  chunks.forEach((c, i) => {
    out.push(String(rewritten[i] || '').replace(/^\n+|\n+$/g, ''))
    if (c.separatorAfter) out.push(c.separatorAfter)
  })
  return out.join('')
}

/** 生成 llama-server 启动命令（供 UI 复制） */
export function deaiLaunchCommand(opts: { loraPath?: string; baseGguf?: string; port?: number } = {}): string {
  const root = portableRoot()
  const binary = path.join(root, 'llamacpp', 'llama-server.exe')
  const base = opts.baseGguf || path.join(root, 'models', 'Qwen3.5-4B-Q4_K_M.gguf')
  const lora = opts.loraPath || findDeaiLora() || path.join(root, 'models', DEAI_LORA_FILE)
  return [
    `"${binary}"`,
    `-m "${base}"`,
    `--lora "${lora}"`,
    '-ngl 99 -c 4096',
    '--reasoning off --reasoning-budget 0',
    `--port ${opts.port || 8080}`,
  ].join(' ')
}

/** 调用 OpenAI 兼容端点逐块去 AI 味；未就绪时返回明确占位提示 */
export async function rewriteDeaiText(opts: DeaiRewriteOptions): Promise<DeaiRewriteResult> {
  const t0 = Date.now()
  const env = deaiEnvironment()
  if (!env.loraReady) {
    return {
      ok: false,
      error: `去 AI 味 LoRA 尚未下载：${DEAI_LORA_FILE}`,
      hint: `请从 ${DEAI_DOWNLOAD_URL} 下载约 130MB 的 GGUF LoRA，放到 E:/moe-local/models/（或设置 MOE_DEAI_LORA_PATH），再用 ${env.launchCommand} 启动本地服务。`,
    }
  }
  const chunks = splitCleanChunks(opts.text, opts.targetChars, opts.maxChars)
  if (!chunks.length) return { ok: false, error: '输入正文为空' }

  const baseUrl = (opts.baseUrl || env.endpoint).replace(/\/+$/, '')
  const backend = opts.backend || 'llamacpp'
  const temperature = opts.temperature ?? 0.62
  const topP = opts.topP ?? 0.9
  const repeatPenalty = opts.repeatPenalty ?? 1.08
  const rewritten: string[] = []

  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i]
    const extraBody: Record<string, unknown> = { min_p: 0.0 }
    if (backend === 'vllm') {
      extraBody.chat_template_kwargs = { enable_thinking: false }
      extraBody.repetition_penalty = repeatPenalty
    } else {
      extraBody.repeat_penalty = repeatPenalty
    }
    let resp: Response
    try {
      resp = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${opts.apiKey || 'EMPTY'}`,
        },
        body: JSON.stringify({
          model: opts.model || DEAI_MODEL_NAME,
          messages: [
            { role: 'system', content: DEAI_SYSTEM_PROMPT },
            { role: 'user', content: c.text },
          ],
          temperature,
          top_p: topP,
          max_tokens: Math.max(512, Math.ceil(c.charCount * 1.9)),
          ...extraBody,
        }),
      })
    } catch (e) {
      return {
        ok: false,
        error: `本地去 AI 味服务不可达（${baseUrl}）：${(e as Error).message}`,
        hint: `请先启动：${env.launchCommand}`,
      }
    }
    if (!resp.ok) {
      return { ok: false, error: `去 AI 味服务返回 ${resp.status}：${(await resp.text()).slice(0, 300)}` }
    }
    const payload = (await resp.json()) as { choices?: Array<{ message?: { content?: string } }> }
    const out = String(payload.choices?.[0]?.message?.content || '').trim()
    if (!out) return { ok: false, error: `第 ${c.index}/${chunks.length} 块返回空内容` }
    rewritten.push(out)
    opts.onProgress?.(i + 1, chunks.length, countNonWs(out) / Math.max(1, c.charCount))
  }
  const finalText = joinCleanChunks(chunks, rewritten)
  return {
    ok: true,
    text: finalText,
    chunks: chunks.length,
    chars: countNonWs(finalText),
    elapsedMs: Date.now() - t0,
  }
}
