// 小说库与 LLaMA-Factory 微调 HTTP 路由（挂载于 router.ts dispatch 入口）
import fs from 'fs'
import path from 'path'
import {
  deleteNovel,
  ensureNovelDb,
  getNovelContent,
  importNovel,
  listNovels,
  novelStats,
  searchNovels,
  updateNovelMeta,
} from './novel-db'
import { probeFinetuneEnvironment } from './environment'
import { buildChatSftDataset, chatCorpusStats } from './chat-corpus'
import { deaiEnvironment, rewriteDeaiText, splitCleanChunks } from './deai'
import { handleNovelRoutes } from './novel-routes'
import {
  buildCorpus,
  cancelTrainingJob,
  finetuneRoot,
  getTrainJob,
  getTrainLog,
  listAdapters,
  listExpertOptions,
  listTrainJobs,
  renderTrainYaml,
  resolveExpertSystemPrompt,
  startTrainingJob,
  type CorpusMode,
  type TrainOptions,
} from './trainer'

export interface FinetuneRouteRequest {
  method: string
  path: string
  query?: Record<string, unknown>
  body?: unknown
}

export interface FinetuneRouteResult {
  status: number
  data: unknown
}

function ok(data: unknown): FinetuneRouteResult {
  return { status: 200, data: { ok: true, ...(data as Record<string, unknown>) } }
}
function fail(error: string, hint?: string): FinetuneRouteResult {
  return { status: 200, data: { ok: false, error, ...(hint ? { hint } : {}) } }
}
function str(v: unknown, fallback = ''): string {
  return v === undefined || v === null ? fallback : String(v)
}
function num(v: unknown, fallback: number): number {
  const n = Number(v)
  return Number.isFinite(n) ? n : fallback
}

export async function handleFinetuneRoutes(req: FinetuneRouteRequest): Promise<FinetuneRouteResult | null> {
  const { method, path: p, query: q, body } = req
  if (!p.startsWith('/api/finetune/')) return null
  if (p.startsWith('/api/finetune/novel/')) return handleNovelRoutes(req)
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>
  const id = str(q?.id || b.id)
  try {
    ensureNovelDb()

    if (p === '/api/finetune/probe' && method === 'GET') {
      const env = probeFinetuneEnvironment(listNovels().length)
      return ok({
        env,
        stats: novelStats(),
        adapters: listAdapters(env.target?.ggufPath || ''),
        experts: listExpertOptions(),
      })
    }
    if (p === '/api/finetune/experts' && method === 'GET') {
      return ok({
        experts: listExpertOptions(),
        system: resolveExpertSystemPrompt(str(q?.expertId)),
      })
    }
    if (p === '/api/finetune/novels' && method === 'GET') {
      return ok({ books: listNovels(), stats: novelStats() })
    }
    if (p === '/api/finetune/novels' && method === 'POST') {
      const r = importNovel({
        title: str(b.title) || undefined,
        author: str(b.author) || undefined,
        fileName: str(b.fileName) || undefined,
        content: typeof b.content === 'string' ? b.content : undefined,
        filePath: str(b.filePath) || undefined,
        contentBase64: typeof b.contentBase64 === 'string' ? b.contentBase64 : undefined,
        tags: Array.isArray(b.tags) ? b.tags.map(String) : undefined,
        notes: str(b.notes) || undefined,
      })
      return r.ok ? ok({ book: r.book, stats: novelStats() }) : fail(r.error || '导入失败')
    }
    if (p === '/api/finetune/novels' && method === 'PATCH') {
      const book = updateNovelMeta(id, {
        title: b.title !== undefined ? str(b.title) : undefined,
        author: b.author !== undefined ? str(b.author) : undefined,
        tags: Array.isArray(b.tags) ? b.tags.map(String) : undefined,
        notes: b.notes !== undefined ? str(b.notes) : undefined,
      })
      return book ? ok({ book }) : fail('小说不存在')
    }
    if (p === '/api/finetune/novels' && method === 'DELETE') {
      return deleteNovel(id) ? ok({ deleted: id, stats: novelStats() }) : fail('小说不存在')
    }
    if (p === '/api/finetune/novels/content' && method === 'GET') {
      const r = getNovelContent(id, num(q?.offset, 0), num(q?.limit, 8000))
      return r.ok ? ok(r) : fail(r.error || '读取失败')
    }
    if (p === '/api/finetune/novels/search' && method === 'POST') {
      return ok({ hits: searchNovels(str(b.query), num(b.limit, 20)) })
    }

    if (p === '/api/finetune/chat-corpus' && method === 'GET') {
      return ok({
        stats: chatCorpusStats(),
        experts: listExpertOptions(),
        system: resolveExpertSystemPrompt(str(q?.expertId)),
      })
    }
    if (p === '/api/finetune/chat-corpus' && method === 'POST') {
      const r = buildChatSftDataset({
        expertId: str(b.expertId) || undefined,
        name: str(b.name) || undefined,
        minAssistantChars: num(b.minAssistantChars, 20),
        maxPairs: num(b.maxPairs, 5000),
      })
      return r.ok ? ok(r) : fail(r.error || '对话语料生成失败')
    }

    if (p === '/api/finetune/deai/probe' && method === 'GET') {
      const env = probeFinetuneEnvironment(listNovels().length)
      return ok({ deai: deaiEnvironment({ baseGguf: env.target?.ggufPath, endpoint: env.runtime.endpoint }) })
    }
    if (p === '/api/finetune/deai/preview' && method === 'POST') {
      const chunks = splitCleanChunks(str(b.text), num(b.targetChars, 320), num(b.maxChars, 380))
      return ok({
        chunks: chunks.length,
        chars: chunks.reduce((s, c) => s + c.charCount, 0),
        preview: chunks.slice(0, 5).map((c) => ({ index: c.index, charCount: c.charCount, text: c.text })),
      })
    }
    if (p === '/api/finetune/deai/rewrite' && method === 'POST') {
      const r = await rewriteDeaiText({
        text: str(b.text),
        baseUrl: str(b.baseUrl) || undefined,
        apiKey: str(b.apiKey) || undefined,
        model: str(b.model) || undefined,
        backend: b.backend === 'vllm' || b.backend === 'openai' ? b.backend : 'llamacpp',
        targetChars: num(b.targetChars, 320),
        maxChars: num(b.maxChars, 380),
        temperature: num(b.temperature, 0.62),
        topP: num(b.topP, 0.9),
        repeatPenalty: num(b.repeatPenalty, 1.08),
      })
      return r.ok ? ok(r) : fail(r.error || '去 AI 味失败', r.hint)
    }

    if (p === '/api/finetune/corpus' && method === 'POST') {
      const r = buildCorpus({
        novelIds: Array.isArray(b.novelIds) ? b.novelIds.map(String) : undefined,
        mode: (b.mode === 'sft' ? 'sft' : 'cpt') as CorpusMode,
        chunkChars: num(b.chunkChars, 2048),
        name: str(b.name) || undefined,
        expertId: str(b.expertId) || undefined,
        instructionTemplate: str(b.instructionTemplate) || undefined,
      })
      return r.ok ? ok(r) : fail(r.error || '语料生成失败')
    }
    if (p === '/api/finetune/script' && method === 'GET') {
      // 预览 LLaMA-Factory 训练 YAML 与 dataset_info.json（不启动训练）
      const env = probeFinetuneEnvironment(listNovels().length)
      const datasetDir = str(q?.datasetDir) || path.join(finetuneRoot(), 'datasets')
      const datasetName = str(q?.datasetName) || 'moe_cpt_sample'
      const yaml = renderTrainYaml(
        {
          datasetName,
          datasetDir,
          baseModel: str(q?.baseModel) || env.hfBaseModel,
          outputName: str(q?.outputName) || path.join(finetuneRoot(), 'adapters', 'demo'),
          mode: q?.mode === 'sft' ? 'sft' : 'cpt',
          seqLen: num(q?.seqLen, 2048),
          epochs: num(q?.epochs, 1),
          lr: num(q?.lr, 0.0002),
          loraR: num(q?.loraR, 16),
          loraAlpha: num(q?.loraAlpha, 32),
          batchSize: num(q?.batchSize, 1),
          gradAccum: num(q?.gradAccum, 8),
        },
        str(q?.outputName) || path.join(finetuneRoot(), 'adapters', 'demo')
      )
      const infoPath = path.join(datasetDir, 'dataset_info.json')
      let datasetInfo = '{}'
      try {
        datasetInfo = JSON.stringify(JSON.parse(fs.readFileSync(infoPath, 'utf-8')), null, 2)
      } catch (_e) {
        /* 尚未生成数据集 */
      }
      return ok({ yaml, datasetInfo })
    }

    if (p === '/api/finetune/jobs' && method === 'GET') {
      const env = probeFinetuneEnvironment(listNovels().length)
      return ok({
        jobs: listTrainJobs(),
        adapters: listAdapters(env.target?.ggufPath || ''),
      })
    }
    if (p === '/api/finetune/jobs' && method === 'POST') {
      const env = probeFinetuneEnvironment(listNovels().length)
      const opts: TrainOptions = {
        datasetName: str(b.datasetName),
        datasetDir: str(b.datasetDir) || path.join(finetuneRoot(), 'datasets'),
        corpusPath: str(b.corpusPath) || undefined,
        baseModel: str(b.baseModel) || env.hfBaseModel,
        outputName: str(b.outputName) || `adapter-${Date.now().toString(36)}`,
        mode: b.mode === 'sft' ? 'sft' : 'cpt',
        epochs: num(b.epochs, 1),
        lr: num(b.lr, 0.0002),
        seqLen: num(b.seqLen, 2048),
        loraR: num(b.loraR, 16),
        loraAlpha: num(b.loraAlpha, 32),
        batchSize: num(b.batchSize, 1),
        gradAccum: num(b.gradAccum, 8),
        template: str(b.template) || undefined,
        pythonPath: str(b.pythonPath) || env.python.path || 'python',
        llamafactoryDir: str(b.llamafactoryDir) || env.llamafactory.path || undefined,
      }
      const r = startTrainingJob(opts)
      return r.ok ? ok({ job: r.job }) : fail(r.error || '启动训练失败')
    }
    if (p === '/api/finetune/jobs/log' && method === 'GET') {
      const job = getTrainJob(id)
      if (!job) return fail('任务不存在')
      return ok({ job, log: getTrainLog(id, num(q?.tail, 4000)) })
    }
    if (p === '/api/finetune/jobs/cancel' && method === 'POST') {
      return cancelTrainingJob(str(b.id || id)) ? ok({ cancelled: true }) : fail('无运行中的任务')
    }
    if (p === '/api/finetune/adapters' && method === 'GET') {
      const env = probeFinetuneEnvironment(listNovels().length)
      return ok({ adapters: listAdapters(env.target?.ggufPath || '') })
    }
    return null
  } catch (e) {
    return fail((e as Error).message || '微调接口异常')
  }
}
