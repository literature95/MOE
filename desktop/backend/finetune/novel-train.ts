// train-novel 规范的整章文风训练：模型表、三档预设、SFT/CPT 配置、显存门槛与训练任务管理。
// 与上游 configs/sft_4090.json、configs/cpt_4090.json、presets.py、models.py 保持一致。
// 显存不够时明确拒绝启动（4GB 卡跑不了 4B bf16 LoRA），换到 24GB 卡后直接可用。
import fs from 'fs'
import path from 'path'
import { spawn, type ChildProcess } from 'child_process'
import { finetuneRoot } from './trainer'
import { probeGpu } from './environment'
import { NOVEL_CPT_SCRIPT, NOVEL_SFT_SCRIPT } from './novel-train-py'
import { getNovelProject, processedDirFor, sampleOnlyReason } from './novel-prepare'

export type NovelModelKey = '4b' | '9b'
export type NovelPresetKey = 'quick' | 'standard' | 'careful'
export type NovelTrainMode = 'sft' | 'cpt'
export type NovelJobStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled'

export const NOVEL_SEQ = 6144

export interface NovelModelSpec {
  key: NovelModelKey
  label: string
  name: string
  vramGb: number
  summary: string
}

export const NOVEL_MODELS: Record<NovelModelKey, NovelModelSpec> = {
  '4b': {
    key: '4b',
    label: 'Qwen3.5-4B',
    name: 'unsloth/Qwen3.5-4B',
    vramGb: 10,
    summary: '约 10GB 显存，训得快。新项目先用它跑通。',
  },
  '9b': {
    key: '9b',
    label: 'Qwen3.5-9B',
    name: 'unsloth/Qwen3.5-9B',
    vramGb: 22,
    summary: '约 22GB 显存，长文更连贯，训练要两倍多的时间。',
  },
}
export const NOVEL_DEFAULT_MODEL: NovelModelKey = '4b'
export const NOVEL_PREMISE_MODEL = NOVEL_MODELS['4b'].name

export interface NovelPresetSpec {
  key: NovelPresetKey
  label: string
  summary: string
  config: Record<string, unknown>
}

export const NOVEL_PRESETS: Record<NovelPresetKey, NovelPresetSpec> = {
  quick: {
    key: 'quick',
    label: '试跑',
    summary: '十来分钟走完训练与保存，确认样本、显存和环境都没问题。换模型后也先跑一次。',
    config: {
      max_seq_length: NOVEL_SEQ,
      lora_rank: 8,
      lora_alpha: 8,
      lora_dropout: 0.0,
      learning_rate: 0.0002,
      num_train_epochs: 1,
      max_steps: 20,
      gradient_accumulation_steps: 4,
      warmup_steps: 0.1,
      weight_decay: 0.0,
      lr_scheduler_type: 'constant_with_warmup',
      seed: 3407,
      logging_steps: 1,
      save_total_limit: 1,
      early_stopping_patience: 0,
    },
  },
  standard: {
    key: 'standard',
    label: '标准',
    summary: '默认安排训练，适合先跑通一本长篇。',
    config: {
      max_seq_length: NOVEL_SEQ,
      lora_rank: 16,
      lora_alpha: 16,
      lora_dropout: 0.0,
      learning_rate: 0.0001,
      num_train_epochs: 2,
      max_steps: 0,
      gradient_accumulation_steps: 4,
      warmup_steps: 0.05,
      weight_decay: 0.01,
      lr_scheduler_type: 'cosine',
      seed: 3407,
      logging_steps: 5,
      save_total_limit: 2,
      early_stopping_patience: 2,
    },
  },
  careful: {
    key: 'careful',
    label: '细读',
    summary: '多训一轮、适配更宽，想更贴原文时用。样本少于 150 条时容易背原文。',
    config: {
      max_seq_length: NOVEL_SEQ,
      lora_rank: 32,
      lora_alpha: 32,
      lora_dropout: 0.0,
      learning_rate: 0.0001,
      num_train_epochs: 3,
      max_steps: 0,
      gradient_accumulation_steps: 4,
      warmup_steps: 0.05,
      weight_decay: 0.01,
      lr_scheduler_type: 'cosine',
      seed: 3407,
      logging_steps: 5,
      save_total_limit: 2,
      early_stopping_patience: 2,
    },
  },
}
export const NOVEL_DEFAULT_PRESET: NovelPresetKey = 'quick'

export interface GpuSnapshot {
  name: string
  totalGb: number
  freeGb: number
}

export interface NovelGate {
  ok: boolean
  modelKey: NovelModelKey
  modelLabel: string
  needGb: number
  gpu: GpuSnapshot | null
  reasons: string[]
  hint: string
}

export interface NovelJobOptions {
  projectId?: string
  mode?: NovelTrainMode
  preset?: NovelPresetKey
  modelKey?: NovelModelKey
  runName?: string
  pythonPath?: string
  trainNovelDir?: string
  force?: boolean
}

export interface NovelTrainJob {
  id: string
  projectId?: string
  mode: NovelTrainMode
  preset: NovelPresetKey
  modelKey: NovelModelKey
  modelName: string
  runName: string
  status: NovelJobStatus
  createdAt: string
  startedAt?: string
  finishedAt?: string
  exitCode?: number | null
  logPath: string
  configPath: string
  scriptPath: string
  outputDir: string
  runtime: 'pixi' | 'python'
  progress?: string
  error?: string
}

const running = new Map<string, ChildProcess>()
const cancelled = new Set<string>()

export function normalizeModelKey(key: unknown): NovelModelKey {
  return key === '9b' ? '9b' : '4b'
}

export function normalizePreset(key: unknown): NovelPresetKey {
  return key === 'standard' || key === 'careful' ? key : 'quick'
}

export function estimateNovelSteps(preset: NovelPresetKey, trainSamples: number): number {
  const cfg = NOVEL_PRESETS[preset].config
  const accum = Math.max(1, Number(cfg.gradient_accumulation_steps) || 1)
  const perEpoch = Math.ceil(Math.max(0, trainSamples) / accum)
  const epochs = Number(cfg.num_train_epochs) || 1
  const total = perEpoch * epochs
  const maxSteps = Number(cfg.max_steps) || 0
  if (maxSteps) return total ? Math.min(total, maxSteps) : maxSteps
  return total
}

export function novelPresetList(selected?: NovelPresetKey, trainSamples = 0): Array<Record<string, unknown>> {
  return (Object.keys(NOVEL_PRESETS) as NovelPresetKey[]).map((key) => {
    const spec = NOVEL_PRESETS[key]
    const cfg = spec.config
    return {
      id: key,
      label: spec.label,
      summary: spec.summary,
      epochs: cfg.num_train_epochs,
      maxSteps: cfg.max_steps || null,
      rank: cfg.lora_rank,
      seq: cfg.max_seq_length,
      steps: trainSamples ? estimateNovelSteps(key, trainSamples) : null,
      earlyStop: Boolean(cfg.early_stopping_patience),
      selected: key === selected,
    }
  })
}

export function novelModelList(selected?: NovelModelKey): Array<Record<string, unknown>> {
  const current = selected || NOVEL_DEFAULT_MODEL
  return (Object.keys(NOVEL_MODELS) as NovelModelKey[]).map((key) => {
    const spec = NOVEL_MODELS[key]
    return { id: key, label: spec.label, name: spec.name, vramGb: spec.vramGb, summary: spec.summary, selected: key === current }
  })
}

/** 显存门槛：bf16 LoRA 要整张卡的显存，低于需求直接拒绝，不给「降 4bit」的后门 */
export function novelTrainingGate(modelKey: NovelModelKey, gpu: GpuSnapshot | null): NovelGate {
  const spec = NOVEL_MODELS[modelKey]
  const reasons: string[] = []
  if (!gpu) reasons.push('未检测到 NVIDIA 显卡（nvidia-smi 不可用）')
  else if (gpu.totalGb < spec.vramGb) {
    reasons.push(`${gpu.name} 共 ${gpu.totalGb}GB 显存，${spec.label} bf16 LoRA 需要约 ${spec.vramGb}GB`)
  }
  const ok = reasons.length === 0
  return {
    ok,
    modelKey,
    modelLabel: spec.label,
    needGb: spec.vramGb,
    gpu,
    reasons,
    hint: ok
      ? '显存满足要求，可以先「试跑」20 步确认环境。'
      : `${spec.label} 需要约 ${spec.vramGb}GB 显存；按上游约定不改回 4bit QLoRA，请换到足够显存的显卡再训练（数据与配置已就绪，可直接复用）。`,
  }
}

export function novelSftConfig(opts: {
  preset: NovelPresetKey
  modelKey: NovelModelKey
  trainFile: string
  evalFile: string
  outputDir: string
}): Record<string, unknown> {
  const spec = NOVEL_MODELS[opts.modelKey]
  return {
    model_name: spec.name,
    load_in_4bit: false,
    load_in_16bit: true,
    lora_target_modules: null,
    use_rslora: false,
    per_device_train_batch_size: 1,
    ...NOVEL_PRESETS[opts.preset].config,
    train_file: opts.trainFile,
    eval_file: opts.evalFile,
    output_dir: opts.outputDir,
  }
}

export function novelCptConfig(opts: { modelKey: NovelModelKey; booksFile: string; outputDir: string }): Record<string, unknown> {
  const spec = NOVEL_MODELS[opts.modelKey]
  return {
    model_name: spec.name,
    max_seq_length: 2048,
    load_in_4bit: false,
    load_in_16bit: true,
    lora_rank: 32,
    lora_alpha: 32,
    lora_dropout: 0,
    lora_target_modules: null,
    use_rslora: false,
    learning_rate: 0.0001,
    num_train_epochs: 1,
    per_device_train_batch_size: 1,
    gradient_accumulation_steps: 8,
    warmup_steps: 0.03,
    weight_decay: 0.01,
    lr_scheduler_type: 'cosine',
    seed: 3407,
    logging_steps: 10,
    save_total_limit: 2,
    books_file: opts.booksFile,
    output_dir: opts.outputDir,
  }
}

export function novelRunsRoot(): string {
  return path.join(finetuneRoot(), 'novel-runs')
}

function novelJobsDir(): string {
  const dir = path.join(finetuneRoot(), 'novel-jobs')
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

function jobFile(id: string): string {
  return path.join(novelJobsDir(), `${id}.json`)
}

function saveJob(job: NovelTrainJob): void {
  fs.writeFileSync(jobFile(job.id), JSON.stringify(job, null, 2), 'utf-8')
}

export function listNovelJobs(): NovelTrainJob[] {
  try {
    return fs.readdirSync(novelJobsDir())
      .filter((f) => /^njob_[a-f0-9]{10}\.json$/.test(f))
      .map((f) => JSON.parse(fs.readFileSync(path.join(novelJobsDir(), f), 'utf-8')) as NovelTrainJob)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  } catch (_e) {
    return []
  }
}

export function getNovelJob(id: string): NovelTrainJob | null {
  if (!/^njob_[a-f0-9]{10}$/.test(String(id || ''))) return null
  try {
    return JSON.parse(fs.readFileSync(jobFile(id), 'utf-8')) as NovelTrainJob
  } catch (_e) {
    return null
  }
}

function safeRunName(name: string): string {
  return String(name || '').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 60) || 'run'
}

function copyIfExists(from: string, to: string): boolean {
  if (!fs.existsSync(from)) return false
  fs.mkdirSync(path.dirname(to), { recursive: true })
  fs.copyFileSync(from, to)
  return true
}

function extractProgress(line: string): string | undefined {
  const m = /'loss':\s*([\d.]+).*?'epoch':\s*([\d.]+)/.exec(line)
  if (m) return `loss ${m[1]} · epoch ${m[2]}`
  const e = /'eval_loss':\s*([\d.]+)/.exec(line)
  if (e) return `eval_loss ${e[1]}`
  const p = /(\d+)%\|/.exec(line)
  return p ? `进度 ${p[1]}%` : undefined
}

export function startNovelTrainJob(opts: NovelJobOptions): { ok: boolean; job?: NovelTrainJob; error?: string; gate?: NovelGate } {
  const mode: NovelTrainMode = opts.mode === 'cpt' ? 'cpt' : 'sft'
  const preset = normalizePreset(opts.preset)
  const modelKey = normalizeModelKey(opts.modelKey)
  const spec = NOVEL_MODELS[modelKey]
  const project = opts.projectId ? getNovelProject(opts.projectId) : null
  if (opts.projectId && !project) return { ok: false, error: '项目不存在' }
  const processedDir = processedDirFor(project?.id)
  const sourceFile = mode === 'sft'
    ? path.join(processedDir, 'sft', 'train.jsonl')
    : path.join(processedDir, 'cpt', 'books.jsonl')
  if (!fs.existsSync(sourceFile)) return { ok: false, error: '还没有数据集：请先「清洗并切样本」' }
  if (mode === 'sft') {
    const reason = sampleOnlyReason(sourceFile)
    if (reason) return { ok: false, error: reason }
  }

  const gpu = probeGpu()
  const gate = novelTrainingGate(modelKey, gpu)
  if (!gate.ok && !(opts.force && gpu)) return { ok: false, error: gate.reasons.join('；'), gate }

  if (running.size > 0) return { ok: false, error: '已有训练任务在运行（显卡同一时间只跑一个任务）' }

  const id = `njob_${Date.now().toString(16).padStart(10, '0').slice(-10)}`
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12)
  let runName = safeRunName(opts.runName || `${mode}-${preset}-${stamp}`)
  let outputDir = path.join(novelRunsRoot(), runName)
  if (fs.existsSync(outputDir)) {
    runName = `${runName}-${id.slice(-4)}`
    outputDir = path.join(novelRunsRoot(), runName)
  }
  fs.mkdirSync(path.join(outputDir, 'data'), { recursive: true })

  const frozenData = path.join(outputDir, 'data', mode === 'sft' ? 'train.jsonl' : 'books.jsonl')
  copyIfExists(sourceFile, frozenData)
  if (mode === 'sft') {
    const evalSource = path.join(processedDir, 'sft', 'eval.jsonl')
    if (fs.existsSync(evalSource) && fs.statSync(evalSource).size > 0) {
      copyIfExists(evalSource, path.join(outputDir, 'data', 'eval.jsonl'))
    }
  }

  const config = mode === 'sft'
    ? novelSftConfig({
        preset,
        modelKey,
        trainFile: frozenData,
        evalFile: path.join(outputDir, 'data', 'eval.jsonl'),
        outputDir,
      })
    : novelCptConfig({ modelKey, booksFile: frozenData, outputDir })

  const configPath = path.join(novelJobsDir(), `${id}.config.json`)
  const scriptPath = path.join(novelJobsDir(), `${id}.py`)
  const logPath = path.join(novelJobsDir(), `${id}.log`)
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf-8')
  fs.writeFileSync(scriptPath, mode === 'sft' ? NOVEL_SFT_SCRIPT : NOVEL_CPT_SCRIPT, 'utf-8')

  const trainNovelDir = opts.trainNovelDir || process.env.MOE_TRAIN_NOVEL_DIR || ''
  const usePixi = !!trainNovelDir && fs.existsSync(trainNovelDir)
  const cmd = usePixi ? 'pixi' : (opts.pythonPath || 'python')
  const args = usePixi
    ? ['run', 'python', scriptPath, '--config', configPath]
    : ['-u', scriptPath, '--config', configPath]

  const job: NovelTrainJob = {
    id,
    projectId: project?.id,
    mode,
    preset,
    modelKey,
    modelName: spec.name,
    runName,
    status: 'queued',
    createdAt: new Date().toISOString(),
    logPath,
    configPath,
    scriptPath,
    outputDir,
    runtime: usePixi ? 'pixi' : 'python',
  }
  saveJob(job)

  const log = fs.openSync(logPath, 'a')
  fs.writeSync(log, `[moe] ${mode.toUpperCase()} ${preset} ${spec.name} -> ${outputDir}\n`)
  let child: ChildProcess
  try {
    child = spawn(cmd, args, {
      cwd: usePixi ? path.resolve(trainNovelDir) : outputDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, UNSLOTH_IS_PRESENT: '1', PYTHONIOENCODING: 'utf-8' },
    })
  } catch (e) {
    fs.closeSync(log)
    job.status = 'failed'
    job.error = (e as Error).message
    saveJob(job)
    return { ok: false, error: `无法启动训练进程：${job.error}` }
  }
  running.set(id, child)
  job.status = 'running'
  job.startedAt = new Date().toISOString()
  saveJob(job)

  const onData = (chunk: Buffer) => {
    const text = chunk.toString('utf-8')
    try {
      fs.writeSync(log, text)
    } catch (_e) {
      /* 忽略日志写失败 */
    }
    const prog = extractProgress(text)
    if (prog) {
      job.progress = prog
      saveJob(job)
    }
  }
  child.stdout?.on('data', onData)
  child.stderr?.on('data', onData)
  child.on('error', (err) => {
    try {
      fs.writeSync(log, `\n[spawn error] ${err.message}\n`)
      fs.closeSync(log)
    } catch (_e) {
      /* 忽略 */
    }
    running.delete(id)
    job.status = 'failed'
    job.error = err.message
    job.finishedAt = new Date().toISOString()
    saveJob(job)
  })
  child.on('close', (code) => {
    try {
      fs.closeSync(log)
    } catch (_e) {
      /* 忽略 */
    }
    running.delete(id)
    job.status = code === 0 ? 'done' : cancelled.has(id) ? 'cancelled' : 'failed'
    cancelled.delete(id)
    job.exitCode = code
    job.finishedAt = new Date().toISOString()
    if (code === 0) job.progress = '训练完成'
    saveJob(job)
  })
  return { ok: true, job, gate }
}

export function cancelNovelJob(id: string): boolean {
  const child = running.get(id)
  if (!child) return false
  cancelled.add(id)
  const job = getNovelJob(id)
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

export function getNovelLog(id: string, tail = 4000): string {
  const job = getNovelJob(id)
  if (!job || !fs.existsSync(job.logPath)) return ''
  const text = fs.readFileSync(job.logPath, 'utf-8')
  return text.slice(-Math.max(200, Math.min(20000, tail)))
}

/** 读运行目录的 run_status.json（脚本写的阶段进度） */
export function readNovelRunStatus(id: string): { state?: string; detail?: string; step?: number; total?: number } | null {
  const job = getNovelJob(id)
  if (!job) return null
  try {
    return JSON.parse(fs.readFileSync(path.join(job.outputDir, 'run_status.json'), 'utf-8')) as {
      state?: string
      detail?: string
      step?: number
      total?: number
    }
  } catch (_e) {
    return null
  }
}

/** 训练完的 PEFT LoRA → GGUF LoRA → 挂 llama-server 的命令（换到训练卡后执行） */
export function novelAdapterCommand(adapterDir: string, modelName: string, ggufPath = ''): string {
  const lora = path.join(adapterDir, 'lora')
  const gguf = ggufPath || '<本地 Qwen3.5-4B-Q4_K_M.gguf 路径>'
  return (
    `# 1) 把 PEFT LoRA 转成 GGUF LoRA（llama.cpp 的 convert_lora_to_gguf.py）\n` +
    `python convert_lora_to_gguf.py "${lora}" --base "<${modelName} HF 目录>" --outtype f16 --outfile "${lora}/adapter.gguf"\n` +
    `# 2) 用本地 llama-server 挂载（-c 6144 以上，整章约 4000-6500 字）\n` +
    `"llama-server.exe" -m "${gguf}" --lora "${lora}/adapter.gguf" -ngl 99 -c 8192 --port 8080`
  )
}
