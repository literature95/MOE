// 按 LLaMA-Factory 规范生成训练数据（CPT txt / SFT OpenAI messages）并驱动 llamafactory-cli 训练。
// 语料与适配器均落盘本机；训练子进程只调用固定模块 python -m llamafactory.cli train <yaml>。
import fs from 'fs'
import os from 'os'
import path from 'path'
import { spawn, type ChildProcess } from 'child_process'
import { getNovel, getNovelText, listNovels } from './novel-db'
import { listExpertProfiles } from '../experts/wiki'

export type CorpusMode = 'cpt' | 'sft'
export type JobStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled'

export const DEFAULT_USER_TEMPLATE =
  '请按照《{title}》的文风与叙事方式，写一部小说。要求保持一致的叙述语气、人物刻画与章节节奏。'

export interface ExpertSystemPrompt {
  expertId: string
  name: string
  prompt: string
}

export interface CorpusOptions {
  novelIds?: string[]
  mode?: CorpusMode
  /** 每块字数（CPT 每行一条文档；SFT 每条 assistant 正文） */
  chunkChars?: number
  name?: string
  /** SFT 的 system 专家 id；空则取最近更新的专家 */
  expertId?: string
  /** SFT 的 user 指令模板，支持 {title} {author} {tags} */
  instructionTemplate?: string
}

export interface CorpusResult {
  ok: boolean
  datasetName?: string
  datasetDir?: string
  dataPath?: string
  datasetInfoPath?: string
  chunks?: number
  chars?: number
  books?: number
  mode?: CorpusMode
  system?: ExpertSystemPrompt
  sample?: unknown
  error?: string
}

export interface TrainOptions {
  corpusPath?: string
  datasetName: string
  datasetDir: string
  baseModel: string
  outputName: string
  mode?: CorpusMode
  epochs?: number
  lr?: number
  seqLen?: number
  loraR?: number
  loraAlpha?: number
  batchSize?: number
  gradAccum?: number
  template?: string
  pythonPath?: string
  llamafactoryDir?: string
}

export interface TrainJob {
  id: string
  status: JobStatus
  createdAt: string
  startedAt?: string
  finishedAt?: string
  exitCode?: number | null
  logPath: string
  configPath: string
  adapterDir: string
  options: TrainOptions
  progress?: string
}

export interface AdapterInfo {
  name: string
  dir: string
  files: string[]
  hasSafetensors: boolean
  hasGguf: boolean
  createdAt: string
  sizeMb: number
  launchCommand: string
}

const running = new Map<string, ChildProcess>()
const cancelled = new Set<string>()

export function finetuneRoot(): string {
  return path.resolve(process.env.MOE_FINETUNE_DIR || path.join(os.homedir(), '.moe', 'finetune'))
}

function subDir(name: string): string {
  const p = path.join(finetuneRoot(), name)
  fs.mkdirSync(p, { recursive: true })
  return p
}

function safeName(name: string): string {
  return String(name || '').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'adapter'
}

/** 取 MoE 内化专家作为 SFT 的 system（不含推理时的 choices 提示） */
export function resolveExpertSystemPrompt(expertId?: string): ExpertSystemPrompt {
  const profiles = listExpertProfiles()
  const e = (expertId && profiles.find((p) => p.id === expertId)) || profiles[0]
  if (!e) {
    return {
      expertId: '',
      name: '小说创作专家（默认）',
      prompt: '你是一位擅长长篇小说创作的作家，能稳定保持文风、人物设定与叙事节奏。',
    }
  }
  return {
    expertId: e.id,
    name: e.name,
    prompt: [`## 内化专家：${e.name}`, e.description || '', e.prompt].filter(Boolean).join('\n'),
  }
}

export function listExpertOptions(): Array<{ id: string; name: string; description?: string }> {
  return listExpertProfiles().map((p) => ({ id: p.id, name: p.name, description: p.description }))
}

function cleanParagraphs(text: string): string[] {
  return text
    .split(/\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 8)
    .filter((s) => (s.match(/[\uFFFD\u0000-\u0008]/g) || []).length / s.length < 0.05)
}

/** 按段落边界切块，尽量不切断句子 */
function chunkParagraphs(paras: string[], chunkChars: number): string[] {
  const out: string[] = []
  let buf = ''
  for (const p of paras) {
    if (buf.length + p.length > chunkChars && buf.length >= chunkChars * 0.4) {
      out.push(buf.trim())
      buf = ''
    }
    if (p.length > chunkChars) {
      for (let i = 0; i < p.length; i += chunkChars) {
        const piece = p.slice(i, i + chunkChars).trim()
        if (piece) out.push(piece)
      }
      continue
    }
    buf += (buf ? '\n' : '') + p
  }
  if (buf.trim()) out.push(buf.trim())
  return out
}

function renderInstruction(tpl: string, book: { title: string; author: string; tags: string[] }): string {
  return String(tpl || DEFAULT_USER_TEMPLATE)
    .replace(/\{title\}/g, book.title)
    .replace(/\{author\}/g, book.author || '佚名')
    .replace(/\{tags\}/g, book.tags.join('、') || '小说')
}

/** 合并写入 dataset_info.json，保留已有其它数据集条目 */
function upsertDatasetInfo(datasetDir: string, name: string, entry: Record<string, unknown>): string {
  const infoPath = path.join(datasetDir, 'dataset_info.json')
  let info: Record<string, unknown> = {}
  try {
    if (fs.existsSync(infoPath)) {
      const parsed = JSON.parse(fs.readFileSync(infoPath, 'utf-8')) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        info = parsed as Record<string, unknown>
      }
    }
  } catch (_e) {
    /* 损坏时重建 */
  }
  info[name] = entry
  fs.writeFileSync(infoPath, JSON.stringify(info, null, 2), 'utf-8')
  return infoPath
}

export interface MessagesSample {
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>
}

/** 将 OpenAI messages 样本写为 LLaMA-Factory .json 数组并注册 dataset_info.json */
export function writeMessagesDataset(
  name: string,
  samples: MessagesSample[]
): { datasetName: string; datasetDir: string; dataPath: string; datasetInfoPath: string; sample: MessagesSample | undefined } {
  const datasetName = safeName(name)
  const datasetDir = subDir('datasets')
  const dataPath = path.join(datasetDir, `${datasetName}.json`)
  fs.writeFileSync(dataPath, '[\n' + samples.map((s) => JSON.stringify(s)).join(',\n') + '\n]\n', 'utf-8')
  const datasetInfoPath = upsertDatasetInfo(datasetDir, datasetName, {
    file_name: path.basename(dataPath),
    formatting: 'sharegpt',
    columns: { messages: 'messages' },
    tags: {
      role_tag: 'role',
      content_tag: 'content',
      user_tag: 'user',
      assistant_tag: 'assistant',
      system_tag: 'system',
    },
  })
  return { datasetName, datasetDir, dataPath, datasetInfoPath, sample: samples[0] }
}

/** 生成 LLaMA-Factory 数据集：CPT 为 txt，SFT 为 OpenAI messages 格式 */
export function buildCorpus(opts: CorpusOptions = {}): CorpusResult {
  const mode: CorpusMode = opts.mode === 'sft' ? 'sft' : 'cpt'
  const chunkChars = Math.min(8192, Math.max(128, Math.floor(opts.chunkChars || 2048)))
  const all = listNovels()
  const books = opts.novelIds?.length
    ? opts.novelIds.map((id) => getNovel(id)).filter((b): b is NonNullable<typeof b> => !!b)
    : all
  if (!books.length) return { ok: false, error: '小说库为空或未选中有效小说' }

  const datasetName = safeName(opts.name || `moe_${mode}_${new Date().toISOString().slice(0, 10).replace(/-/g, '')}`)
  const datasetDir = subDir('datasets')
  const system = mode === 'sft' ? resolveExpertSystemPrompt(opts.expertId) : undefined
  const tpl = opts.instructionTemplate || DEFAULT_USER_TEMPLATE
  const lines: string[] = []
  const samples: unknown[] = []
  let totalChars = 0

  for (const book of books) {
    const text = getNovelText(book.id)
    if (!text) continue
    const chunks = chunkParagraphs(cleanParagraphs(text), chunkChars)
    for (const chunk of chunks) {
      if (mode === 'cpt') {
        // LLaMA-Factory 的 txt 加载器按行读文档：每个块写成一行，充分利用 cutoff_len
        const line = chunk.replace(/\s+/g, ' ')
        lines.push(line)
        totalChars += line.length
        if (samples.length < 2) samples.push({ text: line.slice(0, 160) + (line.length > 160 ? '…' : '') })
      } else {
        const sample = {
          messages: [
            { role: 'system', content: system?.prompt || '' },
            { role: 'user', content: renderInstruction(tpl, book) },
            { role: 'assistant', content: chunk },
          ],
        }
        samples.push(sample)
        lines.push(JSON.stringify(sample))
        totalChars += chunk.length
      }
    }
  }
  if (!lines.length) return { ok: false, error: '未能从小说中切出有效语料' }

  const dataPath = path.join(datasetDir, mode === 'cpt' ? `${datasetName}.txt` : `${datasetName}.json`)
  // .json 必须写成合法 JSON 数组；.txt 每行一条文档供 LLaMA-Factory text loader 读取
  fs.writeFileSync(
    dataPath,
    mode === 'cpt' ? lines.join('\n') + '\n' : '[\n' + lines.join(',\n') + '\n]\n',
    'utf-8'
  )

  const entry: Record<string, unknown> =
    mode === 'cpt'
      ? { file_name: path.basename(dataPath), columns: { prompt: 'text' } }
      : {
          file_name: path.basename(dataPath),
          formatting: 'sharegpt',
          columns: { messages: 'messages' },
          tags: {
            role_tag: 'role',
            content_tag: 'content',
            user_tag: 'user',
            assistant_tag: 'assistant',
            system_tag: 'system',
          },
        }
  const datasetInfoPath = upsertDatasetInfo(datasetDir, datasetName, entry)
  return {
    ok: true,
    datasetName,
    datasetDir,
    dataPath,
    datasetInfoPath,
    chunks: lines.length,
    chars: totalChars,
    books: books.length,
    mode,
    system,
    sample: samples[0],
  }
}

/** 生成 LLaMA-Factory 训练 YAML（QLoRA 4bit，stage pt / sft） */
export function renderTrainYaml(opts: TrainOptions, outputName: string): string {
  const stage = opts.mode === 'sft' ? 'sft' : 'pt'
  const lines = [
    '### 模型（本机部署对应的 HF 原权重）',
    `model_name_or_path: ${opts.baseModel}`,
    ...(opts.template ? [`template: ${opts.template}`] : []),
    'quantization_bit: 4',
    'quantization_method: bnb',
    '',
    '### 训练阶段与 LoRA',
    `stage: ${stage}`,
    'do_train: true',
    'finetuning_type: lora',
    `lora_rank: ${Math.min(128, Math.max(1, opts.loraR || 16))}`,
    `lora_alpha: ${Math.min(256, Math.max(1, opts.loraAlpha || 32))}`,
    'lora_target: all',
    '',
    '### 数据集（dataset_dir 下 dataset_info.json 已注册）',
    `dataset_dir: ${opts.datasetDir.replace(/\\/g, '/')}`,
    `dataset: ${opts.datasetName}`,
    `cutoff_len: ${Math.min(8192, Math.max(128, opts.seqLen || 2048))}`,
    'overwrite_cache: true',
    '',
    '### 训练超参',
    `per_device_train_batch_size: ${Math.min(8, Math.max(1, opts.batchSize || 1))}`,
    `gradient_accumulation_steps: ${Math.min(128, Math.max(1, opts.gradAccum || 8))}`,
    `learning_rate: ${opts.lr || 0.0002}`,
    `num_train_epochs: ${Math.min(50, Math.max(0.1, opts.epochs || 1))}`,
    'lr_scheduler_type: cosine',
    'warmup_ratio: 0.1',
    'logging_steps: 10',
    'save_strategy: epoch',
    'save_total_limit: 2',
    'gradient_checkpointing: true',
    'optim: paged_adamw_8bit',
    'fp16: true',
    'bf16: false',
    'report_to: none',
    `output_dir: ${outputName.replace(/\\/g, '/')}`,
  ]
  return lines.join('\n') + '\n'
}

function jobsDir(): string {
  return subDir('jobs')
}

function jobFile(id: string): string {
  return path.join(jobsDir(), `${id}.json`)
}

export function listTrainJobs(): TrainJob[] {
  try {
    return fs.readdirSync(jobsDir())
      .filter((f) => /^job_[a-f0-9]{10}\.json$/.test(f))
      .map((f) => JSON.parse(fs.readFileSync(path.join(jobsDir(), f), 'utf-8')) as TrainJob)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  } catch (_e) {
    return []
  }
}

export function getTrainJob(id: string): TrainJob | null {
  if (!/^job_[a-f0-9]{10}$/.test(id)) return null
  try {
    return JSON.parse(fs.readFileSync(jobFile(id), 'utf-8')) as TrainJob
  } catch (_e) {
    return null
  }
}

function saveJob(job: TrainJob): void {
  fs.writeFileSync(jobFile(job.id), JSON.stringify(job, null, 2), 'utf-8')
}

function extractProgress(line: string): string | undefined {
  const m = /'loss':\s*([\d.]+).*?'epoch':\s*([\d.]+)/.exec(line)
  if (m) return `loss ${m[1]} · epoch ${m[2]}`
  const p = /(\d+)%\|/.exec(line)
  return p ? `进度 ${p[1]}%` : undefined
}

export function startTrainingJob(opts: TrainOptions): { ok: boolean; job?: TrainJob; error?: string } {
  const infoPath = path.join(opts.datasetDir, 'dataset_info.json')
  if (!fs.existsSync(infoPath)) return { ok: false, error: '请先生成 LLaMA-Factory 数据集' }
  try {
    const info = JSON.parse(fs.readFileSync(infoPath, 'utf-8')) as Record<string, unknown>
    if (!info[opts.datasetName]) return { ok: false, error: `数据集未注册：${opts.datasetName}` }
  } catch (_e) {
    return { ok: false, error: 'dataset_info.json 解析失败' }
  }
  if (running.size > 0) return { ok: false, error: '已有训练任务在运行（本地显存不支持并发）' }

  const id = `job_${Date.now().toString(16).padStart(10, '0').slice(-10)}`
  const name = safeName(opts.outputName || id)
  const adapterDir = path.join(subDir('adapters'), name)
  fs.mkdirSync(adapterDir, { recursive: true })
  const configPath = path.join(jobsDir(), `${id}.yaml`)
  const logPath = path.join(jobsDir(), `${id}.log`)
  fs.writeFileSync(configPath, renderTrainYaml(opts, adapterDir), 'utf-8')

  const job: TrainJob = {
    id, status: 'queued', createdAt: new Date().toISOString(),
    logPath, configPath, adapterDir, options: { ...opts, outputName: name },
  }
  saveJob(job)

  const args = ['-m', 'llamafactory.cli', 'train', configPath]
  const log = fs.openSync(logPath, 'a')
  let child: ChildProcess
  try {
    child = spawn(opts.pythonPath || 'python', args, {
      cwd: opts.llamafactoryDir || finetuneRoot(),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
  } catch (e) {
    fs.closeSync(log)
    job.status = 'failed'
    job.progress = (e as Error).message
    saveJob(job)
    return { ok: false, error: `无法启动 Python：${(e as Error).message}` }
  }
  running.set(id, child)
  job.status = 'running'
  job.startedAt = new Date().toISOString()
  saveJob(job)

  const onData = (chunk: Buffer) => {
    const text = chunk.toString('utf-8')
    fs.writeSync(log, text)
    const prog = extractProgress(text)
    if (prog) {
      job.progress = prog
      saveJob(job)
    }
  }
  child.stdout?.on('data', onData)
  child.stderr?.on('data', onData)
  child.on('error', (err) => {
    fs.writeSync(log, `\n[spawn error] ${err.message}\n`)
    fs.closeSync(log)
    running.delete(id)
    job.status = 'failed'
    job.progress = err.message
    job.finishedAt = new Date().toISOString()
    saveJob(job)
  })
  child.on('close', (code) => {
    fs.closeSync(log)
    running.delete(id)
    job.status = code === 0 ? 'done' : cancelled.has(id) ? 'cancelled' : 'failed'
    cancelled.delete(id)
    job.exitCode = code
    job.finishedAt = new Date().toISOString()
    if (code === 0) job.progress = '训练完成'
    saveJob(job)
  })
  return { ok: true, job }
}

export function cancelTrainingJob(id: string): boolean {
  const child = running.get(id)
  if (!child) return false
  cancelled.add(id)
  const job = getTrainJob(id)
  if (job) {
    job.status = 'cancelled'
    saveJob(job)
  }
  try {
    child.kill()
  } catch (_e) {
    /* 忽略 */
  }
  return true
}

export function getTrainLog(id: string, tail = 4000): string {
  const job = getTrainJob(id)
  if (!job || !fs.existsSync(job.logPath)) return ''
  const text = fs.readFileSync(job.logPath, 'utf-8')
  return text.slice(-Math.max(200, Math.min(20000, tail)))
}

/** 生成 llama-server 加载 LoRA 的启动命令 */
export function adapterLaunchCommand(adapterDir: string, ggufPath: string): string {
  const gguf = ggufPath || '<本地 GGUF 路径>'
  const files = fs.existsSync(adapterDir) ? fs.readdirSync(adapterDir) : []
  const ggufLora = files.find((f) => f.endsWith('.gguf'))
  if (ggufLora) {
    return `"llama-server.exe" -m "${gguf}" --lora "${path.join(adapterDir, ggufLora)}" --port 8080`
  }
  return (
    `# 先将 PEFT safetensors 适配器转为 GGUF（llama.cpp export-lora.py），再启动：\n` +
    `python export-lora.py --model "${gguf}" --lora "${adapterDir}" --output "${adapterDir}/adapter.gguf"\n` +
    `"llama-server.exe" -m "${gguf}" --lora "${adapterDir}/adapter.gguf" --port 8080`
  )
}

export function listAdapters(ggufPath = ''): AdapterInfo[] {
  const dir = path.join(finetuneRoot(), 'adapters')
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir)
    .filter((f) => fs.statSync(path.join(dir, f)).isDirectory())
    .map((f) => {
      const full = path.join(dir, f)
      const files = fs.readdirSync(full)
      let size = 0
      for (const file of files) {
        try {
          size += fs.statSync(path.join(full, file)).size
        } catch (_e) {
          /* 忽略 */
        }
      }
      return {
        name: f,
        dir: full,
        files,
        hasSafetensors: files.some((x) => x.includes('adapter_model') && x.endsWith('.safetensors')),
        hasGguf: files.some((x) => x.endsWith('.gguf')),
        createdAt: fs.statSync(full).mtime.toISOString(),
        sizeMb: +(size / (1024 * 1024)).toFixed(2),
        launchCommand: adapterLaunchCommand(full, ggufPath),
      }
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
}
