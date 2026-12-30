// 整章文风训练（train-novel 规范）HTTP 路由：项目 / 清洗切窗 / 命题反推 / 训练任务。
// 全部挂在 /api/finetune/novel/* 下，由 handleFinetuneRoutes 统一转发。
import {
  createNovelProject,
  deleteNovelProject,
  getNovelProject,
  listNovelProjects,
  premiseProgress,
  prepareNovelDataset,
  readPreparedSummary,
  updateNovelProject,
} from './novel-prepare'
import { cancelPremiseJob, pendingPremises, readPremiseStatus, startPremiseJob } from './novel-premise'
import {
  cancelNovelJob,
  getNovelJob,
  getNovelLog,
  listNovelJobs,
  novelAdapterCommand,
  novelModelList,
  novelPresetList,
  novelTrainingGate,
  normalizeModelKey,
  normalizePreset,
  readNovelRunStatus,
  startNovelTrainJob,
  type NovelTrainJob,
} from './novel-train'
import { probeGpu } from './environment'

export interface NovelRouteRequest {
  method: string
  path: string
  query?: Record<string, unknown>
  body?: unknown
}

export interface NovelRouteResult {
  status: number
  data: unknown
}

function ok(data: Record<string, unknown>): NovelRouteResult {
  return { status: 200, data: { ok: true, ...data } }
}
function fail(error: string, extra?: Record<string, unknown>): NovelRouteResult {
  return { status: 200, data: { ok: false, error, ...(extra || {}) } }
}
function str(v: unknown, fallback = ''): string {
  return v === undefined || v === null ? fallback : String(v)
}
function num(v: unknown, fallback: number): number {
  const n = Number(v)
  return Number.isFinite(n) ? n : fallback
}

function jobWithCommand(job: NovelTrainJob): NovelTrainJob & { launchCommand?: string } {
  if (job.status !== 'done') return job
  return { ...job, launchCommand: novelAdapterCommand(job.outputDir, job.modelName) }
}

export function handleNovelRoutes(req: NovelRouteRequest): NovelRouteResult | null {
  const { method, path: p, query: q, body } = req
  if (!p.startsWith('/api/finetune/novel/')) return null
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>
  const projectId = str(q?.projectId || b.projectId) || undefined

  if (p === '/api/finetune/novel/state' && method === 'GET') {
    const modelKey = normalizeModelKey(q?.modelKey)
    const gate = novelTrainingGate(modelKey, probeGpu())
    const prepared = readPreparedSummary(projectId)
    const trainSamples = prepared.ok ? prepared.stats?.trainSamples || 0 : 0
    const pending = projectId || prepared.ok ? pendingPremises(projectId) : { todo: [], total: 0 }
    return ok({
      projects: listNovelProjects(),
      models: novelModelList(modelKey),
      presets: novelPresetList(undefined, trainSamples),
      gate,
      prepared,
      premiseStatus: readPremiseStatus(projectId),
      premise: { ...premiseProgress(projectId), pending: pending.todo.length },
      jobs: listNovelJobs().map(jobWithCommand),
      trainNovelDir: str(process.env.MOE_TRAIN_NOVEL_DIR) || null,
    })
  }

  if (p === '/api/finetune/novel/projects' && method === 'POST') {
    const project = createNovelProject({
      name: str(b.name),
      novelIds: Array.isArray(b.novelIds) ? b.novelIds.map(String) : [],
    })
    return ok({ project, projects: listNovelProjects() })
  }
  if (p === '/api/finetune/novel/projects' && method === 'PATCH') {
    const project = updateNovelProject(str(b.id), {
      name: b.name !== undefined ? str(b.name) : undefined,
      novelIds: Array.isArray(b.novelIds) ? b.novelIds.map(String) : undefined,
    })
    return project ? ok({ project, projects: listNovelProjects() }) : fail('项目不存在')
  }
  if (p === '/api/finetune/novel/projects' && method === 'DELETE') {
    const id = str(q?.id || b.id)
    return deleteNovelProject(id) ? ok({ deleted: id, projects: listNovelProjects() }) : fail('项目不存在')
  }

  if (p === '/api/finetune/novel/prepare' && method === 'POST') {
    if (projectId && !getNovelProject(projectId)) return fail('项目不存在')
    const r = prepareNovelDataset({
      projectId,
      novelIds: Array.isArray(b.novelIds) ? b.novelIds.map(String) : undefined,
      passageMax: num(b.passageMax, 6000),
      passageMin: num(b.passageMin, 4000),
      contextChars: num(b.contextChars, 600),
      evalRatio: num(b.evalRatio, 0.05),
    })
    return r.ok ? ok({ ...r }) : fail(r.error || '清洗切窗失败')
  }

  if (p === '/api/finetune/novel/premise' && method === 'POST') {
    const r = startPremiseJob({
      projectId,
      baseUrl: str(b.baseUrl) || undefined,
      apiKey: str(b.apiKey) || undefined,
      model: str(b.model) || undefined,
      maxPassages: num(b.maxPassages, 0) || undefined,
    })
    return r.ok ? ok({ ...r }) : fail(r.error || '无法启动命题反推')
  }
  if (p === '/api/finetune/novel/premise/cancel' && method === 'POST') {
    return cancelPremiseJob(projectId) ? ok({ cancelled: true }) : fail('没有正在跑的命题反推任务')
  }

  if (p === '/api/finetune/novel/jobs' && method === 'GET') {
    return ok({ jobs: listNovelJobs().map(jobWithCommand) })
  }
  if (p === '/api/finetune/novel/jobs' && method === 'POST') {
    const r = startNovelTrainJob({
      projectId,
      mode: b.mode === 'cpt' ? 'cpt' : 'sft',
      preset: normalizePreset(b.preset),
      modelKey: normalizeModelKey(b.modelKey),
      runName: str(b.runName) || undefined,
      pythonPath: str(b.pythonPath) || undefined,
      trainNovelDir: str(b.trainNovelDir) || undefined,
      force: b.force === true,
    })
    return r.ok ? ok({ job: r.job, gate: r.gate }) : fail(r.error || '启动训练失败', r.gate ? { gate: r.gate } : undefined)
  }
  if (p === '/api/finetune/novel/jobs/log' && method === 'GET') {
    const id = str(q?.id || b.id)
    const job = getNovelJob(id)
    if (!job) return fail('任务不存在')
    return ok({ job, log: getNovelLog(id, num(q?.tail, 4000)), runStatus: readNovelRunStatus(id) })
  }
  if (p === '/api/finetune/novel/jobs/cancel' && method === 'POST') {
    return cancelNovelJob(str(b.id || q?.id)) ? ok({ cancelled: true }) : fail('无运行中的任务')
  }

  return null
}
