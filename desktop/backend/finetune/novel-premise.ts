// train-novel 的命题反推（premise.py 的 TypeScript 移植）：读每段正文，反推出作者动笔前的写作命题，
// 结果按正文内容 id 追加进 premises.jsonl（可断点续跑）；走 OpenAI 兼容端点（本地 llama-server 或云端 provider）。
import fs from 'fs'
import path from 'path'
import { cutAtSentence, countChars } from './novel-text'
import { loadPremises, prepareNovelDataset, premisesPath, processedDirFor } from './novel-prepare'

export const PREMISE_EDITOR = '你是小说编辑，擅长替作者把一段正文还原成动笔前的写作命题。'
export const PREMISE_ASK =
  '下面是小说《{book}》{where}的正文，约 {chars} 字。\n\n{text}\n\n' +
  '为这段正文写一个写作命题：作者只看这个命题，就能写出这段情节。\n' +
  '要求：60 到 150 字，一段话；写清楚出场人物、地点、发生了什么、情绪怎么变、这一段停在哪里；' +
  '用自己的话概括，不抄原句，不评价文笔，不加标题、序号和引号。'

export interface PassageRow {
  id: string
  book: string
  chapter: string
  text: string
}

export interface PremiseJobOptions {
  projectId?: string
  baseUrl?: string
  apiKey?: string
  model?: string
  maxPassages?: number
  temperature?: number
  maxTokens?: number
  onProgress?: (done: number, total: number, premise: string) => void
}

export interface PremiseStatus {
  state: 'idle' | 'running' | 'done' | 'failed' | 'cancelled'
  done: number
  total: number
  detail: string
  error?: string
  updated: number
}

export interface PremiseJobResult {
  ok: boolean
  started?: boolean
  total?: number
  pending?: number
  error?: string
}

const running = new Map<string, { cancelled: boolean }>()

function statusFile(projectId?: string): string {
  return path.join(path.dirname(processedDirFor(projectId)), 'premise_status.json')
}

export function readPremiseStatus(projectId?: string): PremiseStatus {
  const empty: PremiseStatus = { state: 'idle', done: 0, total: 0, detail: '', updated: 0 }
  try {
    const raw = JSON.parse(fs.readFileSync(statusFile(projectId), 'utf-8')) as Partial<PremiseStatus>
    return {
      state: raw.state || 'idle',
      done: Number(raw.done || 0),
      total: Number(raw.total || 0),
      detail: String(raw.detail || ''),
      error: raw.error ? String(raw.error) : undefined,
      updated: Number(raw.updated || 0),
    }
  } catch (_e) {
    return empty
  }
}

function writeStatus(projectId: string | undefined, patch: Partial<PremiseStatus>): void {
  const prev = readPremiseStatus(projectId)
  const next: PremiseStatus = { ...prev, ...patch, updated: Date.now() }
  try {
    fs.mkdirSync(path.dirname(statusFile(projectId)), { recursive: true })
    fs.writeFileSync(statusFile(projectId), JSON.stringify(next, null, 2), 'utf-8')
  } catch (_e) {
    /* 状态文件写失败不影响主流程 */
  }
}

export function premiseAsk(row: { book?: string; chapter?: string; text: string }): string {
  const chapter = String(row.chapter || '')
  return PREMISE_ASK.replace('{book}', String(row.book || ''))
    .replace('{where}', chapter ? `「${chapter}」` : '中一段')
    .replace('{chars}', String(countChars(row.text)))
    .replace('{text}', row.text)
}

/** 清理模型输出：去「命题：」前缀、去换行与引号、截到句末且不超过 220 字 */
export function tidyPremise(text: string): string {
  let s = String(text || '').trim().replace(/^(?:写作)?命题[:：]\s*/, '')
  s = s.replace(/\s*\n+\s*/g, '').replace(/^[「」“”"' ]+|[「」“”"' ]+$/g, '')
  return cutAtSentence(s, 220)
}

function readPassages(projectId?: string): PassageRow[] {
  const file = path.join(processedDirFor(projectId), 'passages.jsonl')
  if (!fs.existsSync(file)) return []
  const out: PassageRow[] = []
  for (const line of fs.readFileSync(file, 'utf-8').split(/\r?\n/)) {
    if (!line.trim()) continue
    try {
      const row = JSON.parse(line) as PassageRow
      if (row && row.id && row.text) out.push(row)
    } catch (_e) {
      /* 忽略坏行 */
    }
  }
  return out
}

export function pendingPremises(projectId?: string): { todo: PassageRow[]; total: number } {
  const passages = readPassages(projectId)
  const known = loadPremises(premisesPath(processedDirFor(projectId)))
  return { todo: passages.filter((row) => !known[row.id]), total: passages.length }
}

async function askEndpoint(
  opts: PremiseJobOptions,
  userText: string
): Promise<{ ok: boolean; text?: string; error?: string; hint?: string }> {
  const baseUrl = (opts.baseUrl || 'http://127.0.0.1:8080/v1').replace(/\/+$/, '')
  let resp: Response
  try {
    resp = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${opts.apiKey || 'EMPTY'}` },
      body: JSON.stringify({
        model: opts.model || 'qwen3.5-4b',
        messages: [
          { role: 'system', content: PREMISE_EDITOR },
          { role: 'user', content: userText },
        ],
        temperature: opts.temperature ?? 0.6,
        top_p: 0.9,
        repetition_penalty: 1.05,
        max_tokens: opts.maxTokens ?? 240,
        chat_template_kwargs: { enable_thinking: false },
        stream: false,
      }),
      signal: AbortSignal.timeout(180_000),
    })
  } catch (e) {
    return {
      ok: false,
      error: `命题反推服务不可达（${baseUrl}）：${(e as Error).message}`,
      hint: '本地模型需用带 --lora 或原生 llama-server 启动，并保证上下文 ≥ 6144（整章正文约 3000–4800 token）。',
    }
  }
  if (!resp.ok) {
    const body = (await resp.text()).slice(0, 300)
    return {
      ok: false,
      error: `命题反推服务返回 ${resp.status}：${body}`,
      hint: resp.status === 400 ? '若提示上下文超限，请把 llama-server 的 -c 调到 6144 以上' : undefined,
    }
  }
  const payload = (await resp.json()) as { choices?: Array<{ message?: { content?: string } }> }
  return { ok: true, text: String(payload.choices?.[0]?.message?.content || '') }
}

/** 启动后台命题反推；同一项目同时只跑一个。立即返回，进度看 readPremiseStatus */
export function startPremiseJob(opts: PremiseJobOptions = {}): PremiseJobResult {
  const key = opts.projectId || '_adhoc'
  if (running.has(key)) return { ok: false, error: '该项目已有命题反推任务在跑' }
  const { todo, total } = pendingPremises(opts.projectId)
  if (!total) return { ok: false, error: '还没有切好的段落：请先「清洗并切样本」' }
  if (!todo.length) return { ok: false, error: `全部 ${total} 段都已有命题` }
  const limit = Math.max(1, Math.floor(opts.maxPassages || 0)) || todo.length
  const batch = todo.slice(0, limit)
  running.set(key, { cancelled: false })
  writeStatus(opts.projectId, { state: 'running', done: total - todo.length, total, detail: '正在反推命题', error: undefined })
  void runPremiseJob(opts, key, batch, total - todo.length, total)
  return { ok: true, started: true, total, pending: todo.length }
}

async function runPremiseJob(
  opts: PremiseJobOptions,
  key: string,
  batch: PassageRow[],
  alreadyDone: number,
  total: number
): Promise<void> {
  const out = premisesPath(processedDirFor(opts.projectId))
  fs.mkdirSync(path.dirname(out), { recursive: true })
  let done = alreadyDone
  let failed: string | undefined
  for (const row of batch) {
    const state = running.get(key)
    if (!state || state.cancelled) {
      writeStatus(opts.projectId, { state: 'cancelled', done, total, detail: '已停止命题反推' })
      running.delete(key)
      return
    }
    const r = await askEndpoint(opts, premiseAsk(row))
    if (!r.ok) {
      failed = [r.error, r.hint].filter(Boolean).join(' · ')
      break
    }
    const premise = tidyPremise(r.text || '')
    if (countChars(premise) >= 20) {
      fs.appendFileSync(out, JSON.stringify({ id: row.id, premise }) + '\n', 'utf-8')
      done++
      opts.onProgress?.(done, total, premise)
    }
    writeStatus(opts.projectId, {
      state: 'running',
      done,
      total,
      detail: `正在写命题：${row.book} ${row.chapter || ''}`.trim(),
    })
  }
  running.delete(key)
  if (failed) {
    writeStatus(opts.projectId, { state: 'failed', done, total, detail: failed, error: failed })
    return
  }
  writeStatus(opts.projectId, { state: 'running', done, total, detail: '命题写好了，正在重新切样本' })
  const rebuilt = prepareNovelDataset({ projectId: opts.projectId })
  if (!rebuilt.ok) {
    const msg = `重新切样本失败：${rebuilt.error || ''}`
    writeStatus(opts.projectId, { state: 'failed', done, total, detail: msg, error: msg })
    return
  }
  writeStatus(opts.projectId, {
    state: 'done',
    done: total,
    total,
    detail: `${rebuilt.stats?.withPremise || 0} / ${rebuilt.stats?.passages || total} 段有命题，样本已重新切好`,
  })
}

export function cancelPremiseJob(projectId?: string): boolean {
  const key = projectId || '_adhoc'
  const state = running.get(key)
  if (!state) return false
  state.cancelled = true
  return true
}

/** 测试用：直接跑一批（不落后台），返回写入的命题数 */
export async function runPremiseBatchForTest(
  opts: PremiseJobOptions,
  rows: Array<{ book?: string; chapter?: string; text: string; id?: string }>
): Promise<{ ok: boolean; written: number; error?: string }> {
  let written = 0
  for (const row of rows) {
    const r = await askEndpoint(opts, premiseAsk(row))
    if (!r.ok) return { ok: false, written, error: r.error }
    const premise = tidyPremise(r.text || '')
    if (countChars(premise) >= 20) {
      const out = premisesPath(processedDirFor(opts.projectId))
      fs.mkdirSync(path.dirname(out), { recursive: true })
      fs.appendFileSync(out, JSON.stringify({ id: row.id || 'x', premise }) + '\n', 'utf-8')
      written++
    }
  }
  return { ok: true, written }
}
