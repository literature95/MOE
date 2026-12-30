// 小说库与本地微调 API
import { request } from './api'

export interface NovelRecord {
  id: string
  title: string
  author: string
  fileName: string
  encoding: string
  bytes: number
  chars: number
  paragraphs: number
  sha256: string
  tags: string[]
  notes: string
  importedAt: string
  updatedAt: string
}

export interface NovelStats {
  count: number
  totalChars: number
  totalBytes: number
  tags: string[]
  dbPath: string
  sqliteAvailable: boolean
}

export interface FinetuneCheck {
  id: string
  ok: boolean
  label: string
  detail: string
  fix?: string
}

export interface LocalFinetuneTarget {
  id: string
  label: string
  baseUrl: string
  model: string
  ggufPath: string | null
  ggufSizeGb: number | null
  isActive: boolean
}

export interface FinetuneEnvironment {
  target: LocalFinetuneTarget | null
  candidates: LocalFinetuneTarget[]
  runtime: { installed: boolean; binary: string | null; loraCapable: boolean; endpoint: string }
  gpu: { name: string; totalGb: number; freeGb: number } | null
  python: {
    available: boolean
    path: string | null
    version: string | null
    torch: boolean
    cuda: boolean
    peft: boolean
    transformers: boolean
    bitsandbytes: boolean
  }
  llamafactory: { installed: boolean; path: string | null; version: string | null }
  hfBaseModel: string
  hfCache: { dir: string; models: string[] }
  novelCount: number
  checks: FinetuneCheck[]
  ready: boolean
  installCommand: string
  note: string
}

export interface TrainJob {
  id: string
  status: 'queued' | 'running' | 'done' | 'failed' | 'cancelled'
  createdAt: string
  startedAt?: string
  finishedAt?: string
  exitCode?: number | null
  logPath: string
  adapterDir: string
  options: Record<string, unknown>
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

export interface CorpusResult {
  ok: boolean
  datasetName?: string
  datasetDir?: string
  dataPath?: string
  datasetInfoPath?: string
  chunks?: number
  pairs?: number
  chars?: number
  books?: number
  mode?: 'cpt' | 'sft'
  system?: { expertId: string; name: string; prompt: string }
  sample?: unknown
  error?: string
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

export interface ExpertOption {
  id: string
  name: string
  description?: string
}

export interface FinetuneProbe {
  ok: boolean
  env?: FinetuneEnvironment
  stats?: NovelStats
  adapters?: AdapterInfo[]
  error?: string
}

export function fetchFinetuneProbe(): Promise<FinetuneProbe> {
  return request('GET', '/api/finetune/probe')
}
export function fetchNovels(): Promise<{ ok: boolean; books: NovelRecord[]; stats: NovelStats }> {
  return request('GET', '/api/finetune/novels')
}
export function importNovelApi(body: {
  title?: string
  author?: string
  fileName?: string
  filePath?: string
  contentBase64?: string
  tags?: string[]
}): Promise<{ ok: boolean; book?: NovelRecord; stats?: NovelStats; error?: string }> {
  return request('POST', '/api/finetune/novels', { body })
}
export function deleteNovelApi(id: string): Promise<{ ok: boolean; error?: string }> {
  return request('DELETE', '/api/finetune/novels', { query: { id } })
}
export function fetchNovelContent(
  id: string,
  offset: number,
  limit = 8000
): Promise<{ ok: boolean; content?: string; totalChars?: number; offset?: number; hasMore?: boolean }> {
  return request('GET', '/api/finetune/novels/content', {
    query: { id, offset: String(offset), limit: String(limit) },
  })
}
export function searchNovelsApi(query: string): Promise<{
  ok: boolean
  hits: Array<{ book: NovelRecord; snippet: string }>
}> {
  return request('POST', '/api/finetune/novels/search', { body: { query } })
}
export function fetchExpertOptions(): Promise<{
  ok: boolean
  experts: ExpertOption[]
  system: { expertId: string; name: string; prompt: string }
}> {
  return request('GET', '/api/finetune/experts')
}
export function fetchChatCorpusStats(): Promise<{
  ok: boolean
  stats: { sessions: number; pairs: number; chars: number; dir: string }
  experts: ExpertOption[]
  system: { expertId: string; name: string; prompt: string }
}> {
  return request('GET', '/api/finetune/chat-corpus')
}
export function buildChatCorpusApi(body: {
  expertId?: string
  name?: string
  minAssistantChars?: number
}): Promise<CorpusResult> {
  return request('POST', '/api/finetune/chat-corpus', { body })
}
export function fetchDeaiProbe(): Promise<{ ok: boolean; deai?: DeaiEnvironment }> {
  return request('GET', '/api/finetune/deai/probe')
}
export function previewDeaiChunksApi(body: {
  text: string
  targetChars?: number
  maxChars?: number
}): Promise<{
  ok: boolean
  chunks?: number
  chars?: number
  preview?: Array<{ index: number; charCount: number; text: string }>
  error?: string
}> {
  return request('POST', '/api/finetune/deai/preview', { body })
}
export function rewriteDeaiApi(body: {
  text: string
  baseUrl?: string
  backend?: 'llamacpp' | 'vllm' | 'openai'
  targetChars?: number
  maxChars?: number
  temperature?: number
  topP?: number
  repeatPenalty?: number
}): Promise<{
  ok: boolean
  text?: string
  chunks?: number
  chars?: number
  elapsedMs?: number
  error?: string
  hint?: string
}> {
  return request('POST', '/api/finetune/deai/rewrite', { body })
}
export function buildCorpusApi(body: {
  novelIds?: string[]
  mode?: 'cpt' | 'sft'
  chunkChars?: number
  name?: string
  expertId?: string
  instructionTemplate?: string
}): Promise<CorpusResult> {
  return request('POST', '/api/finetune/corpus', { body })
}
export function fetchTrainConfigPreview(query: {
  datasetName: string
  datasetDir: string
  mode?: 'cpt' | 'sft'
  baseModel?: string
  seqLen?: number
}): Promise<{ ok: boolean; yaml?: string; datasetInfo?: string }> {
  return request('GET', '/api/finetune/script', {
    query: {
      datasetName: query.datasetName,
      datasetDir: query.datasetDir,
      ...(query.mode ? { mode: query.mode } : {}),
      ...(query.baseModel ? { baseModel: query.baseModel } : {}),
      ...(query.seqLen ? { seqLen: String(query.seqLen) } : {}),
    },
  })
}
export function fetchTrainJobs(): Promise<{
  ok: boolean
  jobs: TrainJob[]
  adapters: AdapterInfo[]
}> {
  return request('GET', '/api/finetune/jobs')
}
export function startTrainingApi(body: {
  datasetName: string
  datasetDir: string
  baseModel: string
  outputName: string
  mode?: 'cpt' | 'sft'
  epochs?: number
  lr?: number
  seqLen?: number
  loraR?: number
  loraAlpha?: number
  batchSize?: number
  gradAccum?: number
}): Promise<{ ok: boolean; job?: TrainJob; error?: string }> {
  return request('POST', '/api/finetune/jobs', { body })
}
export function fetchTrainLog(id: string): Promise<{ ok: boolean; job?: TrainJob; log?: string }> {
  return request('GET', '/api/finetune/jobs/log', { query: { id } })
}
export function cancelTrainingApi(id: string): Promise<{ ok: boolean; error?: string }> {
  return request('POST', '/api/finetune/jobs/cancel', { body: { id } })
}

// —— 整章文风训练（train-novel 规范）——

export interface NovelProject {
  id: string
  name: string
  novelIds: string[]
  createdAt: string
  updatedAt: string
}

export interface NovelBookStats {
  book: string
  chars: number
  chapters: number
  sceneBreaks: number
  rawChars: number
  junkLines: number
  duplicateLines: number
  mergedLines: number
  duplicateChapters: number
  train: number
  eval: number
}

export interface NovelPrepareStats {
  books: NovelBookStats[]
  trainSamples: number
  evalSamples: number
  passages: number
  withPremise: number
  passageMax: number
  passageMin: number
  contextChars: number
}

export interface NovelSampleRow {
  instruction: string
  input: string
  output: string
  book: string
  chapter: string
  id: string
}

export interface NovelGate {
  ok: boolean
  modelKey: string
  modelLabel: string
  needGb: number
  gpu: { name: string; totalGb: number; freeGb: number } | null
  reasons: string[]
  hint: string
}

export interface NovelTrainJob {
  id: string
  projectId?: string
  mode: 'sft' | 'cpt'
  preset: string
  modelKey: string
  modelName: string
  runName: string
  status: 'queued' | 'running' | 'done' | 'failed' | 'cancelled'
  createdAt: string
  startedAt?: string
  finishedAt?: string
  exitCode?: number | null
  logPath: string
  outputDir: string
  runtime: 'pixi' | 'python'
  progress?: string
  error?: string
  launchCommand?: string
}

export interface NovelState {
  ok: boolean
  projects: NovelProject[]
  models: Array<{ id: string; label: string; name: string; vramGb: number; summary: string; selected: boolean }>
  presets: Array<{
    id: string
    label: string
    summary: string
    epochs: number
    maxSteps: number | null
    rank: number
    seq: number
    steps: number | null
    earlyStop: boolean
    selected: boolean
  }>
  gate: NovelGate
  prepared: { ok: boolean; processedDir?: string; stats?: NovelPrepareStats; sample?: NovelSampleRow; error?: string }
  premiseStatus: { state: string; done: number; total: number; detail: string; error?: string; updated: number }
  premise: { total: number; withPremise: number; premisesFile: string; pending: number }
  jobs: NovelTrainJob[]
  trainNovelDir: string | null
  error?: string
}

export function fetchNovelState(projectId?: string, modelKey?: string): Promise<NovelState> {
  return request('GET', '/api/finetune/novel/state', {
    query: {
      ...(projectId ? { projectId } : {}),
      ...(modelKey ? { modelKey } : {}),
    },
  })
}
export function createNovelProjectApi(body: {
  name?: string
  novelIds?: string[]
}): Promise<{ ok: boolean; project?: NovelProject; projects?: NovelProject[]; error?: string }> {
  return request('POST', '/api/finetune/novel/projects', { body })
}
export function updateNovelProjectApi(body: {
  id: string
  name?: string
  novelIds?: string[]
}): Promise<{ ok: boolean; project?: NovelProject; projects?: NovelProject[]; error?: string }> {
  return request('PATCH', '/api/finetune/novel/projects', { body })
}
export function deleteNovelProjectApi(id: string): Promise<{ ok: boolean; error?: string }> {
  return request('DELETE', '/api/finetune/novel/projects', { query: { id } })
}
export function prepareNovelApi(body: {
  projectId?: string
  passageMax?: number
  passageMin?: number
  contextChars?: number
  evalRatio?: number
}): Promise<{
  ok: boolean
  processedDir?: string
  stats?: NovelPrepareStats
  sample?: NovelSampleRow
  error?: string
}> {
  return request('POST', '/api/finetune/novel/prepare', { body })
}
export function startNovelPremiseApi(body: {
  projectId?: string
  baseUrl?: string
  apiKey?: string
  model?: string
  maxPassages?: number
}): Promise<{ ok: boolean; started?: boolean; total?: number; pending?: number; error?: string }> {
  return request('POST', '/api/finetune/novel/premise', { body })
}
export function cancelNovelPremiseApi(projectId?: string): Promise<{ ok: boolean; error?: string }> {
  return request('POST', '/api/finetune/novel/premise/cancel', { body: { projectId } })
}
export function startNovelTrainApi(body: {
  projectId?: string
  mode?: 'sft' | 'cpt'
  preset?: string
  modelKey?: string
  runName?: string
  force?: boolean
}): Promise<{ ok: boolean; job?: NovelTrainJob; gate?: NovelGate; error?: string }> {
  return request('POST', '/api/finetune/novel/jobs', { body })
}
export function fetchNovelJobLog(id: string): Promise<{
  ok: boolean
  job?: NovelTrainJob
  log?: string
  runStatus?: { state?: string; detail?: string; step?: number; total?: number } | null
  error?: string
}> {
  return request('GET', '/api/finetune/novel/jobs/log', { query: { id } })
}
export function cancelNovelJobApi(id: string): Promise<{ ok: boolean; error?: string }> {
  return request('POST', '/api/finetune/novel/jobs/cancel', { body: { id } })
}
