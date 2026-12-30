// 共享 dispatcher：21 个非流式路由（从 http-server.js 抽取）
// pipe 和 http 传输层共用，保证路由逻辑单一数据源
import fs from 'fs'
import path from 'path'
import { randomUUID } from 'crypto'
import { loadConfig, saveConfig, mergeConfig, loadRoles, saveRoles } from './store/config'
import {
  loadMessages,
  saveMessages,
  listSessions,
  getMemoryUsage,
  getGlobalMemoryUsage,
  sessionExists,
  deleteSession,
  renameSession,
  getCompressCandidates,
  applyCompression,
  forkSession,
} from './store/memory'
import { listProviders } from './models/providers'
import { getUsage } from './models/usage'
import { readTimings, summarizeTimings, formatReplay, clearTimings } from './timing'
import { fetchProviderModels } from './models/model-list'
import {
  deployLocalModel,
  getLocalRuntimeStatus,
  getOllamaInstallCommand,
  probeHardware,
  recommendLocalModels,
  stopManagedOllama,
} from './models/local-deploy'
import {
  getPortableRuntimeStatus,
  startPortableServer,
  stopPortableServer,
} from './models/portable-deploy'
import { getLLM } from './models/llm'
import { loadAllSkills } from './skills/manager'
import { buildSelfImprovingErm } from './skills/self-improving-erm'
import { ensureExpertMindSnapshot, listExpertMindSnapshots, readExpertMindSnapshot } from './experts/mind-graph'
import {
  listExperts,
  compileExpertFromSkill,
  refineExpert,
  rollbackExpert,
  deleteExpert,
  evolveExpert,
  setExpertCases,
} from './experts/manager'
import { forgeExpert } from './experts/forge'
import { learnFolder, previewFolder } from './experts/learn-folder'
import { handleExpertLayerRoutes } from './experts/layer-routes'
import { handleOkfRoutes } from './experts/okf-routes'
import { handleHarnessRoutes } from './harness/routes'
import { handleProjectRoutes } from './projects/project-routes'
import { handleFinetuneRoutes } from './finetune/finetune-routes'
import { handleWorldRoutes } from './worlds/routes'
import {
  expertAgentType,
  expertLaunchSpecFor,
  formatExpertCatalog,
  listExpertLaunchSpecs,
} from './experts/launch'
import {
  listExpertUsage,
  recordExpertUsage,
  trainExpertFromUsage,
  updateExpertData,
  type ExpertDataPatch,
  type ExpertUsageOutcome,
  type ExpertUsageSource,
} from './experts/training'
import type { ExpertLLMConfig, ExpertEvalCase } from './experts/manager'
import { respondPermission, getPermissionManager } from './permissions'
import { releasePlanState } from './tools/plan-mode'
import { getResumeStatus, clearActiveTurn } from './store/session'
import { searchSessions } from './store/search'
import { setCurrentBrowserUrl } from './tools/web-fetch'
import {
  getRoutingSnapshot,
  updateRoutingConfig,
  resetRoutingHealth,
} from './routing/gateway'
import {
  resolveWorkspaceFile,
  listWorkHistory,
  getWorkHistoryItem,
  restoreWorkVersion,
  snapshotWorkFile,
} from './work-history'
import {
  WORK_INPUT_DIR,
  WORK_OUTPUT_DIR,
  WORK_INPUT_ASSETS_DIR,
  WORK_INPUT_FILE,
} from './work'
import {
  listMissions,
  loadMission,
  createMission,
  updateMission,
  deleteMission,
  readEvents,
  getMissionStats,
  rebuildMissionIndex,
  normalizeExpertIds,
} from './missions/store'
import type { UpdateMissionPatch } from './missions/store'
import {
  activateMission,
  pauseMission,
  resumeMission,
  respondEscalation,
  runMissionNow,
  triggerMission,
} from './missions/runner'
import { answerAsk, resolveGateAndWake } from './missions/coordination'
import { removeSubtaskWorkspace } from './missions/subtasks'
import { runMemoryUpkeep, undoMemory } from './missions/memory'
import { runLookAround, adoptSuggestion, dismissSuggestion } from './missions/lookaround'
import { ingestEvent, normalizeGithubWebhook } from './missions/events'
import { getMissionGuide } from './missions/guide'
import { draftContract } from './missions/judge'
import { resolveLLMFromConfig } from './missions/llm'
import type { MissionLLM } from './missions/types'

// ===== workspace 目录树辅助 =====

const IGNORE_DIRS = new Set([
  'node_modules', '.git', '__pycache__', '.venv', 'venv', 'env',
  'dist', 'build', '.next', '.nuxt', 'target', '.cache', '.idea',
])
const MAX_READ_BYTES = 1024 * 1024 // 1MB

function _entryIgnored(name: string, showAll: boolean): boolean {
  if (name.startsWith('.')) return !showAll
  return !showAll && IGNORE_DIRS.has(name)
}

function _dirHasChildren(dirPath: string, showAll: boolean): boolean {
  try {
    for (const child of fs.readdirSync(dirPath, { withFileTypes: true })) {
      if (!_entryIgnored(child.name, showAll)) return true
    }
  } catch (_e) {
    return false
  }
  return false
}

function _buildShallow(dirPath: string, showAll = false): Array<Record<string, unknown>> {
  const items: Array<Record<string, unknown>> = []
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true })
  } catch (_e) {
    return items
  }
  entries.sort((a, b) => {
    const aDir = a.isDirectory() ? 0 : 1
    const bDir = b.isDirectory() ? 0 : 1
    if (aDir !== bDir) return aDir - bDir
    return a.name.toLowerCase().localeCompare(b.name.toLowerCase())
  })
  for (const entry of entries) {
    if (_entryIgnored(entry.name, showAll)) continue
    try {
      if (entry.isDirectory()) {
        items.push({
          name: entry.name,
          type: 'dir',
          hasChildren: _dirHasChildren(path.join(dirPath, entry.name), showAll),
        })
      } else if (entry.isFile()) {
        let size = 0
        try {
          size = fs.statSync(path.join(dirPath, entry.name)).size
        } catch (_e) {
          /* 忽略 */
        }
        items.push({ name: entry.name, type: 'file', size })
      }
    } catch (_e) {
      continue
    }
  }
  return items
}

function _walkDir(
  root: string,
  current: string,
  showAll: boolean,
  cb: (rel: string, name: string, isDir: boolean) => boolean
): void {
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(current, { withFileTypes: true })
  } catch (_e) {
    return
  }
  for (const entry of entries) {
    if (_entryIgnored(entry.name, showAll)) continue
    const full = path.join(current, entry.name)
    const rel = path.relative(root, full)
    if (entry.isDirectory()) {
      if (!cb(rel, entry.name, true)) return
      _walkDir(root, full, showAll, cb)
    } else if (entry.isFile()) {
      if (!cb(rel, entry.name, false)) return
    }
  }
}

function _walkFiles(
  root: string,
  current: string,
  showAll: boolean,
  cb: (fullPath: string, rel: string) => boolean
): void {
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(current, { withFileTypes: true })
  } catch (_e) {
    return
  }
  for (const entry of entries) {
    if (_entryIgnored(entry.name, showAll)) continue
    const full = path.join(current, entry.name)
    const rel = path.relative(root, full)
    if (entry.isDirectory()) {
      _walkFiles(root, full, showAll, cb)
    } else if (entry.isFile()) {
      if (!cb(full, rel)) return
    }
  }
}

// ===== web fetch 辅助 =====

function _cleanHtmlText(fragment: string): string {
  let txt = fragment.replace(/<[^>]+>/g, ' ')
  txt = txt.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  txt = txt.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ')
  return txt.replace(/\s+/g, ' ').trim()
}

function _extractBlocks(
  raw: string,
  maxBlocks = 80
): Array<{ tag: string; text: string }> {
  const blocks: Array<{ tag: string; text: string }> = []
  const seen = new Set<string>()
  const pattern = /<(h[1-6]|p|li|blockquote|pre)\b[^>]*>([\s\S]*?)<\/\1>/gi
  let m: RegExpExecArray | null
  while ((m = pattern.exec(raw)) !== null) {
    const tag = m[1].toLowerCase()
    let text = _cleanHtmlText(m[2])
    if (text.length < 8) continue
    if (text.length > 500) text = text.slice(0, 500) + '...'
    const key = text.slice(0, 80)
    if (seen.has(key)) continue
    seen.add(key)
    blocks.push({ tag, text })
    if (blocks.length >= maxBlocks) break
  }
  return blocks
}

// ===== dispatcher =====

interface DispatchRequest {
  method: string
  path: string
  query: Record<string, string>
  body: unknown
  /** 原始请求头（HTTP 传输层提供；pipe 传输层可缺省） */
  headers?: Record<string, string | string[] | undefined>
}

interface DispatchResult {
  status: number
  data: unknown
}

async function dispatch(req: DispatchRequest): Promise<DispatchResult> {
  const { method, path: p, query: q, body } = req

  // OKF v0.3 专家记忆库路由（索引 / 查询 / lint / 三态修订 / 蒸馏）
  const okf = handleOkfRoutes(req)
  if (okf) return okf

  // HTML 世界路由（单文件 HTML 的收藏 / 读取 / 重命名 / 删除）
  const world = handleWorldRoutes(req)
  if (world) return world

  // Harness 组件化路由（profile 选型 / 复盘统计）
  const harness = handleHarnessRoutes(req)
  if (harness) return harness

  // 项目（工作区）层记忆路由（清单 / 检索 / 写入 / 人工确认 / 蒸馏）
  const project = handleProjectRoutes(req)
  if (project) return project

  // 小说库与本地模型微调路由（txt 导入 / 语料 / QLoRA 训练 / LoRA 适配器）
  const finetune = await handleFinetuneRoutes(req)
  if (finetune) return finetune

  // 专家三件套内核路由（llm-wiki 知识底座 + skills 补充 / 门控治理 / ERM 索引演化）独立模块
  const expertLayer = await handleExpertLayerRoutes(req)
  if (expertLayer) return expertLayer

  // ===== 基础 =====
  if (p === '/api/health') return { status: 200, data: { status: 'ok' } }

  // 前端上报内置浏览器当前展示页面的 URL（供 web_fetch 缺省抓当前页）
  if (p === '/api/browser/current' && method === 'PUT') {
    const u = String((body as { url?: unknown } | undefined)?.url || '')
    setCurrentBrowserUrl(u)
    return { status: 200, data: { ok: true } }
  }

  if (p === '/api/models/providers' && method === 'GET') {
    return { status: 200, data: { providers: listProviders() } }
  }

  if (p === '/api/models/list' && method === 'POST') {
    const b = (body || {}) as { provider?: string; base_url?: string; api_key?: string }
    const result = await fetchProviderModels({
      provider: b.provider,
      base_url: b.base_url,
      api_key: b.api_key,
    })
    return { status: 200, data: result }
  }

  if (p === '/api/skills' && method === 'GET') {
    const allSkills = loadAllSkills()
    return {
      status: 200,
      data: {
        skills: allSkills.map((s) => ({
          name: s.name,
          description: s.description,
          instructions: s.instructions,
          tools: s.tools,
          triggers: s.triggers,
          model: s.model,
        })),
      },
    }
  }

  // 本机模型部署：硬件画像 + 可部署模型推荐 + Ollama 一键部署
  if (p === '/api/local-model/probe' && method === 'GET') {
    try {
      const hardware = probeHardware()
      return {
        status: 200,
        data: {
          ok: true,
          hardware,
          models: recommendLocalModels(hardware),
          runtime: await getLocalRuntimeStatus(),
          installCommand: getOllamaInstallCommand(),
        },
      }
    } catch (e) {
      return { status: 200, data: { ok: false, error: e instanceof Error ? e.message : String(e) } }
    }
  }
  if (p === '/api/local-model/status' && method === 'GET') {
    return { status: 200, data: { ok: true, runtime: await getLocalRuntimeStatus() } }
  }
  if (p === '/api/local-model/deploy' && method === 'POST') {
    const b = (body || {}) as { model?: string }
    const tag = typeof b.model === 'string' ? b.model.trim() : ''
    const r = await deployLocalModel(tag)
    return { status: r.ok ? 200 : 400, data: r }
  }
  if (p === '/api/local-model/stop' && method === 'POST') {
    return { status: 200, data: stopManagedOllama() }
  }
  if (p === '/api/portable-model/probe' && method === 'GET') {
    return { status: 200, data: { ok: true, runtime: await getPortableRuntimeStatus() } }
  }
  if (p === '/api/portable-model/start' && method === 'POST') {
    const b = (body || {}) as { model?: string; mmproj?: string; context?: number }
    const r = await startPortableServer(b)
    return { status: r.ok ? 200 : 400, data: r }
  }
  if (p === '/api/portable-model/stop' && method === 'POST') {
    return { status: 200, data: stopPortableServer() }
  }

  // self-improving 技能 · ERM 只读投影（审计查询，绝不写入记忆文件）
  if (p === '/api/skills/self-improving/erm' && method === 'GET') {
    try {
      const dir = typeof q.dir === 'string' && q.dir.trim() ? q.dir.trim() : undefined
      return { status: 200, data: { ok: true, erm: buildSelfImprovingErm({ dir }) } }
    } catch (e) {
      return { status: 200, data: { ok: false, error: e instanceof Error ? e.message : String(e) } }
    }
  }

  // 专家思维关系图谱：教材层(绿) / 记忆层(黄) / 经历层(红)，快照即完整图谱
  if (p === '/api/experts/mind-graph' && method === 'GET') {
    try {
      const expertId = typeof q.expert_id === 'string' ? q.expert_id.trim() : ''
      if (!expertId) return { status: 200, data: { ok: false, error: '缺少 expert_id' } }
      const rawVer = typeof q.version === 'string' ? Number(q.version) : NaN
      const version = Number.isFinite(rawVer) && rawVer > 0 ? Math.floor(rawVer) : undefined
      const graph = version == null
        ? ensureExpertMindSnapshot(expertId)
        : readExpertMindSnapshot(expertId, version) || ensureExpertMindSnapshot(expertId)
      const snapshots = listExpertMindSnapshots(expertId)
      return { status: 200, data: { ok: true, graph, snapshots } }
    } catch (e) {
      return { status: 200, data: { ok: false, error: e instanceof Error ? e.message : String(e) } }
    }
  }

  // ===== 专家内化（Expert cultivation）=====
  // 技能是训练数据；compile 蒸馏成内化手册，refine 用对话/反馈迭代，rollback 回滚。
  if (p === '/api/experts' && method === 'GET') {
    return {
      status: 200,
      data: {
        experts: listExperts().map((e) => ({
          ...e,
          // 派发名：可作为 agent 工具 subagent_type（expert:<id>）加载使用
          agent_type: expertAgentType(e.id),
          // 列表不返回历史版本的全文（避免响应过大），只保留版本元数据
          history: e.history.map((h) => ({ version: h.version, at: h.at, note: h.note })),
        })),
      },
    }
  }
  // 专家启动规格目录（对应 Orca 的 launch spec 目录）：列出/按 id 查询可派发智能体规格
  if (p === '/api/experts/launch' && method === 'GET') {
    const lq = (q || {}) as { expert_id?: string }
    if (lq.expert_id) {
      const spec = expertLaunchSpecFor(String(lq.expert_id))
      return spec
        ? { status: 200, data: { ok: true, spec } }
        : { status: 200, data: { ok: false, error: `expert not found: ${lq.expert_id}` } }
    }
    const specs = listExpertLaunchSpecs()
    return {
      status: 200,
      data: {
        ok: true,
        specs: specs.map((s) => ({
          id: s.id,
          agent_type: s.agentType,
          name: s.name,
          description: s.description,
          allowed_tools: s.allowedTools,
          model: s.model || null,
          version: s.version,
          source_skill: s.sourceSkill,
          triggers: s.triggers,
          prompt_chars: s.systemPrompt.length,
        })),
        catalog: formatExpertCatalog(specs),
      },
    }
  }
  // 数据层：编辑专家数据（名称/描述/手册/工具白名单/模型/触发场景），改手册自动升版留历史
  if (p === '/api/experts/update' && method === 'POST') {
    const b = (body || {}) as {
      expert_id?: string
      name?: string
      description?: string
      prompt?: string
      allowed_tools?: string[]
      model?: string | null
      triggers?: string[]
      base_version?: number
    }
    const id = String(b.expert_id || '').trim()
    if (!id) return { status: 200, data: { ok: false, error: 'expert_id required' } }
    const patch: ExpertDataPatch = {}
    if (b.name !== undefined) patch.name = b.name
    if (b.description !== undefined) patch.description = b.description
    if (b.prompt !== undefined) patch.prompt = b.prompt
    if (b.allowed_tools !== undefined) patch.allowedTools = b.allowed_tools
    if (b.model !== undefined) patch.model = b.model
    if (b.triggers !== undefined) patch.triggers = b.triggers
    try {
      const expert = updateExpertData(id, patch, {
        baseVersion: typeof b.base_version === 'number' ? b.base_version : undefined,
      })
      return { status: 200, data: { ok: true, expert } }
    } catch (e) {
      return { status: 200, data: { ok: false, error: String((e as Error).message || e) } }
    }
  }
  // 训练层：使用记录（每次使用的输入/输出/结果/反馈）
  if (p === '/api/experts/usage' && method === 'GET') {
    const uq = (q || {}) as { expert_id?: string; limit?: string }
    const id = String(uq.expert_id || '').trim()
    if (!id) return { status: 200, data: { ok: false, error: 'expert_id required' } }
    const limit = Number(uq.limit) || 50
    return { status: 200, data: { ok: true, usage: listExpertUsage(id, limit) } }
  }
  if (p === '/api/experts/usage' && method === 'POST') {
    const b = (body || {}) as {
      expert_id?: string
      source?: string
      outcome?: string
      input?: string
      output?: string
      feedback?: string
      session_id?: string
      mission_id?: string
      retrieved?: string[]
    }
    const id = String(b.expert_id || '').trim()
    if (!id) return { status: 200, data: { ok: false, error: 'expert_id required' } }
    const sources: ExpertUsageSource[] = ['chat', 'mission', 'agent', 'manual']
    const outcomes: ExpertUsageOutcome[] = ['success', 'fail', 'corrected', 'unknown']
    const entry = recordExpertUsage(id, {
      source: sources.includes(b.source as ExpertUsageSource) ? (b.source as ExpertUsageSource) : 'manual',
      outcome: outcomes.includes(b.outcome as ExpertUsageOutcome)
        ? (b.outcome as ExpertUsageOutcome)
        : 'unknown',
      input: String(b.input || ''),
      output: String(b.output || ''),
      feedback: b.feedback ? String(b.feedback) : undefined,
      sessionId: b.session_id ? String(b.session_id) : undefined,
      missionId: b.mission_id ? String(b.mission_id) : undefined,
      retrieved: Array.isArray(b.retrieved) ? b.retrieved.map(String) : undefined,
    })
    return entry
      ? { status: 200, data: { ok: true, entry } }
      : { status: 200, data: { ok: false, error: `expert not found: ${id}` } }
  }
  // 训练层：根据使用记录自训练（生成候选手册 + 评测门禁；无 LLM 时确定性复盘沉淀）
  if (p === '/api/experts/train' && method === 'POST') {
    const b = (body || {}) as {
      expert_id?: string
      llm?: ExpertLLMConfig
      use_llm?: boolean
      max_entries?: number
      note?: string
    }
    const id = String(b.expert_id || '').trim()
    if (!id) return { status: 200, data: { ok: false, error: 'expert_id required' } }
    try {
      const r = await trainExpertFromUsage(id, {
        llm: b.llm,
        useLLM: b.use_llm !== false,
        maxEntries: typeof b.max_entries === 'number' ? b.max_entries : undefined,
        note: b.note,
      })
      return { status: 200, data: { ok: true, ...r } }
    } catch (e) {
      return { status: 200, data: { ok: false, error: String((e as Error).message || e) } }
    }
  }
  if (p === '/api/experts/compile' && method === 'POST') {
    const b = (body || {}) as {
      skill_name?: string
      llm?: ExpertLLMConfig
      use_llm?: boolean
      max_chars?: number
      generate_cases?: boolean
    }
    const skillName = String(b.skill_name || '').trim()
    if (!skillName) return { status: 200, data: { ok: false, error: 'skill_name required' } }
    try {
      const expert = await compileExpertFromSkill(skillName, {
        useLLM: b.use_llm !== false,
        llm: b.llm,
        maxChars: typeof b.max_chars === 'number' ? b.max_chars : undefined,
        generateCases: b.generate_cases !== false,
      })
      return { status: 200, data: { ok: true, expert } }
    } catch (e) {
      return { status: 200, data: { ok: false, error: String((e as Error).message || e) } }
    }
  }
  // 按需构建专家：凭角色名 + 职责现场内化；带 mission_id 时顺带加入该任务的协作专家列表
  if (p === '/api/experts/forge' && method === 'POST') {
    const b = (body || {}) as {
      name?: string
      role?: string
      constraints?: string
      llm?: ExpertLLMConfig
      use_llm?: boolean
      max_chars?: number
      mission_id?: string
    }
    try {
      const expert = await forgeExpert({
        name: String(b.name || ''),
        role: String(b.role || ''),
        constraints: b.constraints ? String(b.constraints) : undefined,
        llm: b.llm,
        useLLM: b.use_llm !== false,
        maxChars: typeof b.max_chars === 'number' ? b.max_chars : undefined,
      })
      let mission = null
      if (b.mission_id) {
        const m = loadMission(String(b.mission_id))
        if (m) mission = updateMission(m.id, { expertIds: normalizeExpertIds([...(m.expertIds || [])], expert.id) })
      }
      return { status: 200, data: { ok: true, expert, mission } }
    } catch (e) {
      return { status: 200, data: { ok: false, error: String((e as Error).message || e) } }
    }
  }
  // 给已有专家喂一个本地 skill 文件夹：教材原文落 sources/，可选生成 notes 草稿，不改 MoE.md
  if (p === '/api/experts/learn-folder' && method === 'POST') {
    const b = (body || {}) as {
      expert_id?: string
      folder?: string
      llm?: ExpertLLMConfig
      use_llm?: boolean
      preview?: boolean
    }
    try {
      if (b.preview) {
        return { status: 200, data: { ok: true, preview: previewFolder(String(b.folder || '')) } }
      }
      const result = await learnFolder({
        expertId: String(b.expert_id || ''),
        folder: String(b.folder || ''),
        llm: b.llm,
        useLLM: b.use_llm !== false,
      })
      return { status: 200, data: { ok: true, result } }
    } catch (e) {
      return { status: 200, data: { ok: false, error: String((e as Error).message || e) } }
    }
  }
  if (p === '/api/experts/refine' && method === 'POST') {
    const b = (body || {}) as {
      expert_id?: string
      session_id?: string
      notes?: string
      llm?: ExpertLLMConfig
      max_chars?: number
    }
    if (!b.expert_id) return { status: 200, data: { ok: false, error: 'expert_id required' } }
    try {
      const expert = await refineExpert(String(b.expert_id), {
        llm: b.llm,
        sessionId: b.session_id || undefined,
        notes: b.notes || undefined,
        maxChars: typeof b.max_chars === 'number' ? b.max_chars : undefined,
      })
      return { status: 200, data: { ok: true, expert } }
    } catch (e) {
      return { status: 200, data: { ok: false, error: String((e as Error).message || e) } }
    }
  }
  if (p === '/api/experts/rollback' && method === 'POST') {
    const b = (body || {}) as { expert_id?: string; version?: number }
    if (!b.expert_id || !Number.isFinite(Number(b.version))) {
      return { status: 200, data: { ok: false, error: 'expert_id and version required' } }
    }
    try {
      const expert = rollbackExpert(String(b.expert_id), Number(b.version))
      return { status: 200, data: { ok: true, expert } }
    } catch (e) {
      return { status: 200, data: { ok: false, error: String((e as Error).message || e) } }
    }
  }
  if (p === '/api/experts/evolve' && method === 'POST') {
    const b = (body || {}) as {
      expert_id?: string
      session_id?: string
      notes?: string
      llm?: ExpertLLMConfig
      max_chars?: number
    }
    if (!b.expert_id) return { status: 200, data: { ok: false, error: 'expert_id required' } }
    try {
      const result = await evolveExpert(String(b.expert_id), {
        llm: b.llm,
        sessionId: b.session_id || undefined,
        notes: b.notes || undefined,
        maxChars: typeof b.max_chars === 'number' ? b.max_chars : undefined,
      })
      return { status: 200, data: { ok: true, ...result } }
    } catch (e) {
      return { status: 200, data: { ok: false, error: String((e as Error).message || e) } }
    }
  }
  if (p === '/api/experts/cases' && method === 'POST') {
    const b = (body || {}) as { expert_id?: string; cases?: ExpertEvalCase[] }
    if (!b.expert_id) return { status: 200, data: { ok: false, error: 'expert_id required' } }
    try {
      const expert = setExpertCases(String(b.expert_id), Array.isArray(b.cases) ? b.cases : [])
      return { status: 200, data: { ok: true, expert } }
    } catch (e) {
      return { status: 200, data: { ok: false, error: String((e as Error).message || e) } }
    }
  }
  if (p === '/api/experts' && method === 'DELETE') {
    const id = q.id || ''
    if (!id) return { status: 200, data: { ok: false, error: 'id required' } }
    return { status: 200, data: { ok: deleteExpert(id) } }
  }

  // 六时钟延迟日志与 replay（~/.moe/timing/actions.jsonl）
  if (p === '/api/timing' && method === 'GET') {
    const limit = Math.min(2000, Math.max(1, Number(q?.limit) || 100))
    const records = readTimings(limit)
    return { status: 200, data: { records, stats: summarizeTimings(records) } }
  }
  if (p === '/api/timing/replay' && method === 'GET') {
    const limit = Math.min(2000, Math.max(1, Number(q?.limit) || 30))
    const records = readTimings(limit)
    return { status: 200, data: { table: formatReplay(records, limit), stats: summarizeTimings(records) } }
  }
  if (p === '/api/timing/clear' && method === 'POST') {
    clearTimings()
    return { status: 200, data: { ok: true } }
  }
  if (p === '/api/models/usage' && method === 'GET') {
    return { status: 200, data: getUsage() }
  }

  // ===== 本地模型路由 / 故障转移 / 聚合 =====
  if (p === '/api/routing' && method === 'GET') {
    return { status: 200, data: getRoutingSnapshot() }
  }
  if (p === '/api/routing' && method === 'PUT') {
    try {
      await updateRoutingConfig(body || {})
      return { status: 200, data: { ok: true, ...getRoutingSnapshot() } }
    } catch (e) {
      return { status: 200, data: { ok: false, error: String((e as Error).message || e) } }
    }
  }
  if (p === '/api/routing/reset' && method === 'POST') {
    resetRoutingHealth()
    return { status: 200, data: { ok: true, ...getRoutingSnapshot() } }
  }
  // ===== MCP 状态（阶段 4）=====
  if (p === '/api/mcp/status' && method === 'GET') {
    const { getMcpStatus } = require('./tools/mcp') as typeof import('./tools/mcp')
    const cfg = loadConfig() as { workspace?: string }
    return { status: 200, data: getMcpStatus(cfg.workspace || undefined) }
  }

  // ===== 内置 OCR（Xiaomi-OCR-0，仅本机推理）=====
  if (p === '/api/ocr/config' && method === 'GET') {
    const { loadOcrConfig } = require('./tools/ocr') as typeof import('./tools/ocr')
    return { status: 200, data: loadOcrConfig() }
  }
  if (p === '/api/ocr/config' && method === 'PUT') {
    const { saveOcrConfig } = require('./tools/ocr') as typeof import('./tools/ocr')
    const b = body as Record<string, unknown>
    return {
      status: 200,
      data: saveOcrConfig({
        baseUrl: b.baseUrl === undefined ? undefined : String(b.baseUrl),
        model: b.model === undefined ? undefined : String(b.model),
        backend: b.backend === 'ollama' ? 'ollama' : 'openai',
        maxTokens: b.maxTokens === undefined ? undefined : Number(b.maxTokens),
        temperature: b.temperature === undefined ? undefined : Number(b.temperature),
      }),
    }
  }
  if (p === '/api/ocr/status' && method === 'GET') {
    const { probeOcrStatus } = require('./tools/ocr') as typeof import('./tools/ocr')
    return { status: 200, data: await probeOcrStatus() }
  }
  if (p === '/api/ocr' && method === 'POST') {
    const { runOcr } = require('./tools/ocr') as typeof import('./tools/ocr')
    const b = body as Record<string, unknown>
    try {
      const data = await runOcr(
        {
          image_path: b.image_path === undefined ? undefined : String(b.image_path),
          image_base64: b.image_base64 === undefined ? undefined : String(b.image_base64),
          image_url: b.image_url === undefined ? undefined : String(b.image_url),
        },
        String(b.task || 'page'),
        {
          question: b.question === undefined ? undefined : String(b.question),
          fields: Array.isArray(b.fields) ? b.fields.map(String) : undefined,
          prompt: b.prompt === undefined ? undefined : String(b.prompt),
          maxTokens: b.max_tokens === undefined ? undefined : Number(b.max_tokens),
        }
      )
      return { status: 200, data }
    } catch (e) {
      return { status: 200, data: { error: (e as Error).message || String(e) } }
    }
  }

  // ===== 配置 =====
  if (p === '/api/config' && method === 'GET') {
    return { status: 200, data: loadConfig() }
  }
  if (p === '/api/config' && method === 'PUT') {
    saveConfig(body as Record<string, unknown>)
    return { status: 200, data: { ok: true } }
  }
  if (p === '/api/config' && method === 'PATCH') {
    const stored = loadConfig()
    const merged = mergeConfig(stored, body as Record<string, unknown>)
    saveConfig(merged)
    return { status: 200, data: { ok: true, config: merged } }
  }

  if (p === '/api/roles' && method === 'GET') {
    return { status: 200, data: { roles: loadRoles() } }
  }
  if (p === '/api/roles' && method === 'PUT') {
    const b = body as { roles?: unknown[] }
    const roles = b.roles || []
    if (!Array.isArray(roles)) return { status: 200, data: { ok: false, error: 'roles must be a list' } }
    saveRoles(roles)
    return { status: 200, data: { ok: true } }
  }

  // ===== 会话与记忆 =====
  if (p === '/api/messages' && method === 'GET') {
    const sid = q.session_id || ''
    if (!sid) return { status: 200, data: { messages: [] } }
    return { status: 200, data: { messages: loadMessages(sid) } }
  }

  // 会话列表：query 支持 limit/offset 分页（默认一页 20 条）
  if (p === '/api/sessions' && method === 'GET') {
    const limit = q.limit ? Math.max(1, parseInt(q.limit, 10) || 20) : 20
    const offset = q.offset ? Math.max(0, parseInt(q.offset, 10) || 0) : 0
    return { status: 200, data: { sessions: listSessions(limit, offset) } }
  }

  // T1.5 会话历史全文搜索：query 传 q（≥2 字符），可选 limit
  if (p === '/api/search' && method === 'GET') {
    const query = q.q || ''
    const limit = q.limit ? Math.max(1, parseInt(q.limit, 10) || 20) : 20
    return { status: 200, data: { results: searchSessions(query, limit) } }
  }

  // P2-2 树形 fork：克隆父会话消息到新会话（父不变），meta 记录 parentId
  if (p === '/api/sessions/fork' && method === 'POST') {
    const b = body as { session_id?: string }
    const sid = (b.session_id || '').trim()
    if (!sid) return { status: 200, data: { ok: false, error: 'missing session_id' } }
    const newId = forkSession(sid)
    if (newId === null) return { status: 200, data: { ok: false, error: 'fork failed (parent session not found or empty)' } }
    return { status: 200, data: { ok: true, session_id: newId, parent_id: sid } }
  }

  // 会话重命名：body { session_id, new_name }，改名后会话 id 变为新文件名
  if (p === '/api/sessions/rename' && method === 'POST') {
    const b = body as { session_id?: string; new_name?: string }
    const sid = b.session_id || ''
    const name = (b.new_name || '').trim()
    if (!sid || !name) return { status: 200, data: { ok: false, error: 'missing session_id or new_name' } }
    const newId = renameSession(sid, name)
    if (newId === null) return { status: 200, data: { ok: false, error: 'rename failed (invalid name or target exists)' } }
    return { status: 200, data: { ok: true, session_id: newId } }
  }

  // 删除指定会话：query 传 session_id，调用 deleteSession 抹除磁盘文件
  // T2.6 releasePlanState 同时清空 source:'plan' 规则（会话级 allowedPrompts 失效）
  if (p === '/api/sessions' && method === 'DELETE') {
    const sid = q.session_id || ''
    if (!sid) return { status: 200, data: { ok: false, error: 'missing session_id' } }
    deleteSession(sid)
    releasePlanState(sid, getPermissionManager())
    return { status: 200, data: { ok: true } }
  }

  // §14.2 崩溃恢复状态：activeTurn 存在（进程崩溃遗留）→ resumeAvailable + 最后一条消息
  if (p === '/api/sessions/resume' && method === 'GET') {
    const sid = q.session_id || ''
    if (!sid) return { status: 200, data: { ok: false, error: 'missing session_id' } }
    const status = getResumeStatus(sid)
    return {
      status: 200,
      data: {
        ok: true,
        resume_available: status.resumeAvailable,
        turn_n: status.turnN,
        last_message: status.lastMessage,
      },
    }
  }

  // 用户选择放弃恢复 → 清理 activeTurn，避免下次仍提示
  if (p === '/api/sessions/resume' && method === 'DELETE') {
    const sid = q.session_id || ''
    if (!sid) return { status: 200, data: { ok: false, error: 'missing session_id' } }
    clearActiveTurn(sid)
    return { status: 200, data: { ok: true } }
  }

  // 导入记忆：body 为消息数组，生成新 sessionId 落盘，避免覆盖既有会话
  if (p === '/api/sessions/import' && method === 'POST') {
    const b = body as { messages?: unknown[] }
    const msgs = Array.isArray(b.messages) ? b.messages : []
    if (!msgs.length) return { status: 200, data: { ok: false, error: 'no messages to import' } }
    const newId = randomUUID()
    // saveMessages 内部会按 1MB 容量自动裁剪超出的最早消息
    saveMessages(newId, msgs as Parameters<typeof saveMessages>[1])
    return { status: 200, data: { ok: true, session_id: newId } }
  }

  if (p === '/api/memory/usage' && method === 'GET') {
    const sid = q.session_id || ''
    // session_id 为空 或 会话文件不存在（新会话/过期 sessionId）→ 返回全局用量
    // 确保 MemoryRing(SVG) 与 MemoryTab(div) 始终显示一致且有意义的总量
    if (!sid || !sessionExists(sid)) {
      return { status: 200, data: getGlobalMemoryUsage() }
    }
    return { status: 200, data: getMemoryUsage(sid) }
  }

  if (p === '/api/memory/compress' && method === 'POST') {
    const b = body as {
      session_id: string
      provider?: string
      base_url?: string
      api_key?: string
      model?: string
    }
    const [oldMsgs, count] = getCompressCandidates(b.session_id)
    if (count === 0) return { status: 200, data: { ok: false, error: 'no messages to compress' } }
    const llm = getLLM({
      provider: b.provider || 'openai',
      base_url: b.base_url || '',
      api_key: b.api_key || '',
      model: b.model || 'gpt-4o',
    })
    let prompt = '将以下对话压缩为一段摘要（中文），保留关键信息和决策：\n\n'
    for (const m of oldMsgs) {
      prompt += `${(m && m.role) || 'unknown'}: ${(m && m.content) || ''}\n`
    }
    let summary = ''
    for await (const event of llm.astream([{ role: 'user', content: prompt }])) {
      if (event.type === 'complete') {
        summary = event.content
        break
      }
    }
    applyCompression(b.session_id, count, summary)
    return { status: 200, data: { ok: true, summary } }
  }

  // ===== 测试连通性 =====
  if (p === '/api/test' && method === 'POST') {
    try {
      const llm = getLLM(body as Record<string, unknown>)
      const t0 = Date.now()
      for await (const event of llm.astream([{ role: 'user', content: 'Respond with OK' }])) {
        if (event.type === 'complete') break
      }
      const latency = Date.now() - t0
      return {
        status: 200,
        data: { ok: true, latency_ms: latency, model: (body as { model?: string }).model },
      }
    } catch (e) {
      return { status: 200, data: { ok: false, error: String((e as Error).message || e) } }
    }
  }

  // ===== workspace 文件操作 =====
  if (p === '/api/workspace/tree' && method === 'GET') {
    const wsPath = q.ws_path || ''
    if (!wsPath) return { status: 200, data: { tree: [], error: '' } }
    if (!fs.existsSync(wsPath) || !fs.statSync(wsPath).isDirectory()) {
      return { status: 200, data: { tree: [], error: '工作区目录不存在或不是文件夹' } }
    }
    return { status: 200, data: { tree: _buildShallow(wsPath, q.show_all === '1'), error: '' } }
  }

  if (p === '/api/workspace/subtree' && method === 'GET') {
    const wsPath = q.ws_path || ''
    const dirPath = q.dir_path || ''
    if (!wsPath) return { status: 200, data: { tree: [] } }
    const base = path.resolve(wsPath)
    const target = path.resolve(base, dirPath)
    if (!target.startsWith(base + path.sep) && target !== base) return { status: 200, data: { tree: [] } }
    if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) return { status: 200, data: { tree: [] } }
    return { status: 200, data: { tree: _buildShallow(target, q.show_all === '1') } }
  }

  if (p === '/api/workspace/search' && method === 'GET') {
    const wsPath = q.ws_path || ''
    const queryStr = (q.q || '').trim().toLowerCase()
    if (!wsPath || !queryStr) return { status: 200, data: { results: [] } }
    const base = path.resolve(wsPath)
    if (!fs.existsSync(base) || !fs.statSync(base).isDirectory()) return { status: 200, data: { results: [] } }
    const limit = Math.max(1, Math.min(parseInt(q.limit || '100', 10), 500))
    const showAll = q.show_all === '1'
    const results: Array<Record<string, unknown>> = []
    _walkDir(base, base, showAll, (rel, name, isDir) => {
      if (queryStr && (rel.toLowerCase().includes(queryStr) || name.toLowerCase().includes(queryStr))) {
        results.push({ path: rel.replace(/\\/g, '/'), type: isDir ? 'dir' : 'file', name })
        if (results.length >= limit) return false
      }
      return true
    })
    return { status: 200, data: { results } }
  }

  if (p === '/api/workspace/search-content' && method === 'GET') {
    const wsPath = q.ws_path || ''
    const queryStr = (q.q || '').trim().toLowerCase()
    if (!wsPath || !queryStr) return { status: 200, data: { results: [] } }
    const base = path.resolve(wsPath)
    if (!fs.existsSync(base) || !fs.statSync(base).isDirectory()) return { status: 200, data: { results: [] } }
    const limit = Math.max(1, Math.min(parseInt(q.limit || '50', 10), 100))
    const showAll = q.show_all === '1'
    const results: Array<Record<string, unknown>> = []
    _walkFiles(base, base, showAll, (fullPath, rel) => {
      let stat: fs.Stats
      try {
        stat = fs.statSync(fullPath)
      } catch (_e) {
        return true
      }
      if (stat.size > MAX_READ_BYTES) return true
      let raw: Buffer
      try {
        raw = fs.readFileSync(fullPath)
      } catch (_e) {
        return true
      }
      if (raw.subarray(0, 8192).includes(0)) return true // 二进制文件
      const text = raw.toString('utf-8')
      if (!text.toLowerCase().includes(queryStr)) return true
      const lines = text.split(/\r?\n/)
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].toLowerCase().includes(queryStr)) {
          let preview = lines[i].trim()
          if (preview.length > 180) preview = preview.slice(0, 177) + '...'
          results.push({ path: rel.replace(/\\/g, '/'), type: 'file', name: path.basename(fullPath), line: i + 1, content: preview })
          break
        }
      }
      return results.length < limit
    })
    return { status: 200, data: { results } }
  }

  if (p === '/api/workspace/read' && method === 'GET') {
    const wsPath = q.ws_path || ''
    const filePath = q.file_path || ''
    if (!wsPath || !filePath) return { status: 200, data: { content: '', error: 'missing params' } }
    const base = path.resolve(wsPath)
    const full = path.resolve(base, filePath)
    if (!full.startsWith(base + path.sep) && full !== base) return { status: 200, data: { content: '', error: 'access denied' } }
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) return { status: 200, data: { content: '', error: 'file not found' } }
    try {
      const stat = fs.statSync(full)
      if (stat.size > MAX_READ_BYTES) return { status: 200, data: { content: '', error: `文件过大 (${Math.floor(stat.size / 1024)}KB)，超过 1MB 限制` } }
      const raw = fs.readFileSync(full)
      if (raw.subarray(0, 8192).includes(0)) return { status: 200, data: { content: '', error: '二进制文件，无法以文本展示' } }
      return { status: 200, data: { content: raw.toString('utf-8'), error: '' } }
    } catch (e) {
      return { status: 200, data: { content: '', error: String((e as Error).message || e) } }
    }
  }

  if (p === '/api/workspace/write' && method === 'POST') {
    const b = body as { ws_path?: string; file_path?: string; content?: string }
    const wsPath = b.ws_path || ''
    const filePath = b.file_path || ''
    if (!wsPath || !filePath) return { status: 200, data: { ok: false, error: 'missing params' } }
    const base = path.resolve(wsPath)
    const full = path.resolve(base, filePath)
    if (!full.startsWith(base + path.sep) && full !== base) return { status: 200, data: { ok: false, error: 'access denied' } }
    try {
      fs.mkdirSync(path.dirname(full), { recursive: true })
      fs.writeFileSync(full, b.content || '', 'utf-8')
      return { status: 200, data: { ok: true, error: '' } }
    } catch (e) {
      return { status: 200, data: { ok: false, error: String((e as Error).message || e) } }
    }
  }

  // 工作区重命名：仅允许同目录下改名，拒绝路径分隔符/重名
  if (p === '/api/workspace/rename' && method === 'POST') {
    const b = body as { ws_path?: string; file_path?: string; new_name?: string }
    const wsPath = b.ws_path || ''
    const filePath = b.file_path || ''
    const newName = (b.new_name || '').trim()
    if (!wsPath || !filePath || !newName) {
      return { status: 200, data: { ok: false, path: '', error: 'missing params' } }
    }
    if (/[\\/]/.test(newName) || newName === '.' || newName === '..' || newName.includes('\0')) {
      return { status: 200, data: { ok: false, path: '', error: '名称不能包含路径分隔符' } }
    }
    const base = path.resolve(wsPath)
    if (!fs.existsSync(base) || !fs.statSync(base).isDirectory()) {
      return { status: 200, data: { ok: false, path: '', error: '工作区目录不存在' } }
    }
    const src = resolveWorkspaceFile(wsPath, filePath)
    if (!src) return { status: 200, data: { ok: false, path: '', error: 'access denied' } }
    if (!fs.existsSync(src)) {
      return { status: 200, data: { ok: false, path: '', error: '文件不存在' } }
    }
    if (src === base) {
      return { status: 200, data: { ok: false, path: '', error: '不能重命名工作区根目录' } }
    }
    const relDir = path.relative(base, path.dirname(src))
    const newRel = relDir ? `${relDir.replace(/\\/g, '/')}/${newName}` : newName
    const dest = resolveWorkspaceFile(wsPath, newRel)
    if (!dest) return { status: 200, data: { ok: false, path: '', error: 'access denied' } }
    if (dest === src) {
      return { status: 200, data: { ok: true, path: newRel, error: '' } }
    }
    if (fs.existsSync(dest)) {
      return { status: 200, data: { ok: false, path: '', error: '目标名称已存在' } }
    }
    try {
      fs.renameSync(src, dest)
      return { status: 200, data: { ok: true, path: newRel, error: '' } }
    } catch (e) {
      return { status: 200, data: { ok: false, path: '', error: String((e as Error).message || e) } }
    }
  }

  // 工作区删除：删除文件或目录（目录递归删除），拒绝工作区根目录与越界路径
  if (p === '/api/workspace/delete' && method === 'POST') {
    const b = body as { ws_path?: string; file_path?: string }
    const wsPath = b.ws_path || ''
    const filePath = b.file_path || ''
    const base = path.resolve(wsPath || '.')
    if (!wsPath || !filePath) return { status: 200, data: { ok: false, error: 'missing params' } }
    if (!fs.existsSync(base) || !fs.statSync(base).isDirectory()) {
      return { status: 200, data: { ok: false, error: '工作区目录不存在' } }
    }
    const src = resolveWorkspaceFile(wsPath, filePath)
    if (!src) return { status: 200, data: { ok: false, error: 'access denied' } }
    if (src === base) return { status: 200, data: { ok: false, error: '不能删除工作区根目录' } }
    if (!fs.existsSync(src)) return { status: 200, data: { ok: false, error: '文件不存在' } }
    try {
      fs.rmSync(src, { recursive: true, force: false })
      return { status: 200, data: { ok: true, error: '' } }
    } catch (e) {
      return { status: 200, data: { ok: false, error: String((e as Error).message || e) } }
    }
  }

  // 系统文件选择器选中的绝对路径 → 校验是否在工作区内并转相对路径
  if (p === '/api/workspace/rel' && method === 'GET') {
    const wsPath = q.ws_path || ''
    const absPath = q.abs_path || ''
    if (!wsPath || !absPath) return { status: 200, data: { ok: false, path: '', error: 'missing params' } }
    const base = path.resolve(wsPath)
    const full = path.resolve(absPath)
    const norm = (s: string) => (process.platform === 'win32' ? s.toLowerCase() : s)
    const nb = norm(base)
    const nf = norm(full)
    if (nf !== nb && !nf.startsWith(nb + path.sep)) {
      return { status: 200, data: { ok: false, path: '', error: 'outside workspace' } }
    }
    return {
      status: 200,
      data: { ok: true, path: path.relative(base, full).replace(/\\/g, '/'), error: '' },
    }
  }

  // ===== 工作模式：初始化 input/ 与 output/ 文件夹并迁移旧 input.md =====
  if (p === '/api/work/init' && method === 'POST') {
    const b = body as { ws_path?: string }
    const wsPath = b.ws_path || ''
    if (!wsPath || !fs.existsSync(wsPath) || !fs.statSync(wsPath).isDirectory()) {
      return {
        status: 200,
        data: { ok: false, inputPath: '', created: false, migrated: false, error: '工作区目录不存在' },
      }
    }
    try {
      const inputDir = path.join(wsPath, WORK_INPUT_DIR)
      const outputDir = path.join(wsPath, WORK_OUTPUT_DIR)
      fs.mkdirSync(inputDir, { recursive: true })
      fs.mkdirSync(outputDir, { recursive: true })
      const target = path.join(wsPath, WORK_INPUT_FILE)
      const legacy = path.join(wsPath, 'input.md')
      let migrated = false
      let created = false
      if (!fs.existsSync(target)) {
        if (fs.existsSync(legacy) && fs.statSync(legacy).isFile()) {
          try {
            fs.renameSync(legacy, target)
          } catch (_e) {
            fs.copyFileSync(legacy, target)
            fs.unlinkSync(legacy)
          }
          migrated = true
          created = true
        } else {
          fs.writeFileSync(target, '', 'utf-8')
          created = true
        }
      }
      return {
        status: 200,
        data: { ok: true, inputPath: WORK_INPUT_FILE, created, migrated, error: '' },
      }
    } catch (e) {
      return {
        status: 200,
        data: {
          ok: false,
          inputPath: '',
          created: false,
          migrated: false,
          error: String((e as Error).message || e),
        },
      }
    }
  }

  // ===== 工作模式：输入文档图片资产（保存到 input/input-assets/，读取为 data URL） =====
  if (p === '/api/work/asset' && method === 'POST') {
    const b = body as { ws_path?: string; data_url?: string; name?: string }
    const wsPath = b.ws_path || ''
    if (!wsPath || !fs.existsSync(wsPath) || !fs.statSync(wsPath).isDirectory()) {
      return { status: 200, data: { ok: false, path: '', error: '工作区目录不存在' } }
    }
    const m = /^data:image\/(png|jpeg|jpg|gif|webp|bmp);base64,([\s\S]+)$/i.exec(b.data_url || '')
    if (!m) {
      return {
        status: 200,
        data: { ok: false, path: '', error: '仅支持 png/jpg/gif/webp/bmp 格式的图片' },
      }
    }
    const rawType = m[1].toLowerCase()
    const ext = rawType === 'jpeg' || rawType === 'jpg' ? '.jpg' : `.${rawType}`
    let buf: Buffer
    try {
      buf = Buffer.from(m[2].replace(/\s+/g, ''), 'base64')
    } catch (_e) {
      return { status: 200, data: { ok: false, path: '', error: '图片数据解析失败' } }
    }
    if (!buf.length) return { status: 200, data: { ok: false, path: '', error: '图片内容为空' } }
    if (buf.length > 5 * 1024 * 1024) {
      return { status: 200, data: { ok: false, path: '', error: '图片超过 5MB 限制' } }
    }
    const rel = (() => {
      const rawName = (b.name || '').trim()
      if (rawName) {
        const baseName = path.basename(rawName.replace(/\\/g, '/')).replace(/\.[^.]+$/, '')
        const safe = baseName
          .replace(/[\\/:*?"<>|\0]+/g, '_')
          .replace(/\s+/g, '_')
          .replace(/^\.+/, '')
          .trim()
          .slice(0, 60)
        if (safe) {
          let candidate = `${WORK_INPUT_ASSETS_DIR}/${safe}${ext}`
          let n = 2
          while (fs.existsSync(resolveWorkspaceFile(wsPath, candidate) || '')) {
            candidate = `${WORK_INPUT_ASSETS_DIR}/${safe}-${n}${ext}`
            n++
          }
          return candidate
        }
      }
      return `${WORK_INPUT_ASSETS_DIR}/${Date.now()}-${randomUUID().slice(0, 8)}${ext}`
    })()
    const full = resolveWorkspaceFile(wsPath, rel)
    if (!full) return { status: 200, data: { ok: false, path: '', error: 'access denied' } }
    try {
      fs.mkdirSync(path.dirname(full), { recursive: true })
      fs.writeFileSync(full, buf)
      return { status: 200, data: { ok: true, path: rel, error: '' } }
    } catch (e) {
      return { status: 200, data: { ok: false, path: '', error: String((e as Error).message || e) } }
    }
  }

  if (p === '/api/work/asset' && method === 'GET') {
    const full = resolveWorkspaceFile(q.ws_path || '', q.file_path || '')
    if (!full) return { status: 200, data: { ok: false, data_url: '', error: 'access denied' } }
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
      return { status: 200, data: { ok: false, data_url: '', error: 'file not found' } }
    }
    const ext = path.extname(full).toLowerCase()
    const mime =
      ext === '.png'
        ? 'image/png'
        : ext === '.jpg' || ext === '.jpeg'
          ? 'image/jpeg'
          : ext === '.gif'
            ? 'image/gif'
            : ext === '.webp'
              ? 'image/webp'
              : ext === '.bmp'
                ? 'image/bmp'
                : ext === '.svg'
                  ? 'image/svg+xml'
                  : ext === '.ico'
                    ? 'image/x-icon'
                    : ''
    if (!mime) return { status: 200, data: { ok: false, data_url: '', error: 'not an image' } }
    try {
      const stat = fs.statSync(full)
      if (stat.size > 5 * 1024 * 1024) {
        return { status: 200, data: { ok: false, data_url: '', error: '图片超过 5MB 限制' } }
      }
      const b64 = fs.readFileSync(full).toString('base64')
      return { status: 200, data: { ok: true, data_url: `data:${mime};base64,${b64}`, error: '' } }
    } catch (e) {
      return { status: 200, data: { ok: false, data_url: '', error: String((e as Error).message || e) } }
    }
  }

  // ===== 工作模式：历史版本与手动保存 =====
  if (p === '/api/work/history' && method === 'GET') {
    const full = resolveWorkspaceFile(q.ws_path || '', q.file_path || '')
    if (!full) return { status: 200, data: { versions: [], error: 'access denied' } }
    return { status: 200, data: { versions: listWorkHistory(full), error: '' } }
  }

  if (p === '/api/work/history/item' && method === 'GET') {
    const full = resolveWorkspaceFile(q.ws_path || '', q.file_path || '')
    if (!full) return { status: 200, data: { content: '', version: null, error: 'access denied' } }
    const item = getWorkHistoryItem(full, q.id || '')
    if (!item) return { status: 200, data: { content: '', version: null, error: 'version not found' } }
    return { status: 200, data: { content: item.content, version: item.version, error: '' } }
  }

  if (p === '/api/work/history/restore' && method === 'POST') {
    const b = body as { ws_path?: string; file_path?: string; id?: string }
    const full = resolveWorkspaceFile(b.ws_path || '', b.file_path || '')
    if (!full) return { status: 200, data: { ok: false, error: 'access denied' } }
    const r = restoreWorkVersion(full, b.id || '')
    return { status: 200, data: { ok: r.ok, content: r.content || '', error: r.error || '' } }
  }

  if (p === '/api/work/save' && method === 'POST') {
    const b = body as { ws_path?: string; file_path?: string; content?: string }
    const full = resolveWorkspaceFile(b.ws_path || '', b.file_path || '')
    if (!full) return { status: 200, data: { ok: false, error: 'access denied' } }
    try {
      snapshotWorkFile(full, 'manual')
      fs.mkdirSync(path.dirname(full), { recursive: true })
      fs.writeFileSync(full, b.content ?? '', 'utf-8')
      return { status: 200, data: { ok: true, error: '' } }
    } catch (e) {
      return { status: 200, data: { ok: false, error: String((e as Error).message || e) } }
    }
  }

  // ===== web fetch =====
  if (p === '/api/web/fetch' && method === 'GET') {
    let url = q.url || ''
    if (!url) return { status: 200, data: { title: '', content: '', blocks: [], error: 'missing url' } }
    if (!/^https?:\/\//i.test(url)) url = 'https://' + url
    try {
      const resp = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
        redirect: 'follow',
        signal: AbortSignal.timeout(20000),
      })
      let raw = await resp.text()
      if (raw.length > 2_000_000) raw = raw.slice(0, 2_000_000)

      let title = ''
      const titleMatch = raw.match(/<title[^>]*>([\s\S]*?)<\/title>/i)
      if (titleMatch) title = _cleanHtmlText(titleMatch[1])

      const cleaned = raw.replace(/<(script|style|noscript|svg|iframe|template)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
      const blocks = _extractBlocks(cleaned)
      const content = _cleanHtmlText(cleaned).slice(0, 20000)
      return { status: 200, data: { title, content, blocks, error: '' } }
    } catch (e) {
      return { status: 200, data: { title: '', content: '', blocks: [], error: String((e as Error).message || e) } }
    }
  }

  // ===== 权限（§10.4）：弹窗响应 =====
  if (p === '/api/permission' && method === 'POST') {
    const b = body as { request_id?: string; allow?: boolean; remember?: boolean }
    if (!b.request_id) return { status: 200, data: { ok: false, error: 'missing request_id' } }
    const ok = respondPermission(b.request_id, b.allow === true, b.remember === true)
    return { status: 200, data: { ok, responded: ok } }
  }

  if (p === '/api/permissions' && method === 'GET') {
    return { status: 200, data: { rules: getPermissionManager().getRules() } }
  }

  // ===== 自治任务（Mission）：目标 + 验收合同 → 持续自动完成 =====
  if (p === '/api/missions' && method === 'GET') {
    return { status: 200, data: { missions: listMissions() } }
  }

  if (p === '/api/missions/stats' && method === 'GET') {
    return { status: 200, data: { ok: true, stats: getMissionStats() } }
  }

  if (p === '/api/missions/reindex' && method === 'POST') {
    return { status: 200, data: { ok: true, ...rebuildMissionIndex() } }
  }

  if (p === '/api/missions/guide' && method === 'GET') {
    return { status: 200, data: { ok: true, ...getMissionGuide(q.topic || 'mission') } }
  }

  if (p === '/api/missions' && method === 'POST') {
    const b = (body || {}) as Record<string, unknown>
    try {
      const workspace = String(b.workspace || '').trim()
      if (!workspace) {
        return { status: 200, data: { ok: false, error: '工作区必填：请指定任务工作区绝对路径' } }
      }
      const m = createMission({
        objective: String(b.objective || ''),
        title: b.title ? String(b.title) : undefined,
        expertId: b.expert_id ? String(b.expert_id) : b.expertId ? String(b.expertId) : undefined,
        expertIds: Array.isArray(b.expert_ids)
          ? b.expert_ids.map(String)
          : Array.isArray(b.expertIds)
            ? b.expertIds.map(String)
            : undefined,
        acceptance: b.acceptance,
        schedule: b.schedule,
        budget: b.budget,
        permissionTier: b.permission_tier ?? b.permissionTier,
        workspace,
        llm: (b.llm as MissionLLM | undefined) || undefined,
        subgoals: Array.isArray(b.subgoals) ? b.subgoals.map(String) : undefined,
        milestones: b.milestones,
        memory: b.memory,
        triggers: b.triggers,
        harnessProfile: b.harness_profile ? String(b.harness_profile) : b.harnessProfile ? String(b.harnessProfile) : undefined,
        draft: b.draft === true,
      })
      return { status: 200, data: { ok: true, mission: m } }
    } catch (e) {
      return { status: 200, data: { ok: false, error: String((e as Error).message || e) } }
    }
  }

  if (p === '/api/missions/draft-contract' && method === 'POST') {
    const b = (body || {}) as { objective?: string; workspace?: string; llm?: MissionLLM }
    const objective = String(b.objective || '').trim()
    if (!objective) return { status: 200, data: { ok: false, error: 'objective is required' } }
    const llm = b.llm
      ? {
          provider: b.llm.provider || 'openai',
          base_url: b.llm.base_url || '',
          api_key: b.llm.api_key || '',
          model: b.llm.model || '',
          temperature: 0.2,
        }
      : resolveLLMFromConfig()
    const r = await draftContract(objective, llm, b.workspace)
    return {
      status: 200,
      data: { ok: true, contract: r.contract, drafted: r.drafted, error: r.error || '' },
    }
  }

  if (p === '/api/inbox' && method === 'GET') {
    const inbox = listMissions()
      .filter((m) => m.escalation && !m.escalation.resolvedAt)
      .map((m) => ({
        mission_id: m.id,
        title: m.title,
        objective: m.objective,
        status: m.status,
        escalation: m.escalation,
      }))
    return { status: 200, data: { inbox } }
  }

  // 通用入站 webhook：外部系统 POST { mission_id, event, payload, source } → 触发对应任务立即执行
  if (p === '/api/webhook' && method === 'POST') {
    const b = (body || {}) as {
      mission_id?: string
      missionId?: string
      event?: string
      payload?: unknown
      source?: string
    }
    const mid = String(b.mission_id || b.missionId || '').trim()
    if (!mid) return { status: 200, data: { ok: false, error: 'mission_id is required' } }
    const r = triggerMission(mid, { event: b.event, payload: b.payload, source: b.source || 'webhook' })
    return { status: r.ok ? 200 : 404, data: r }
  }

  // 事件触发自动化（P2-9）：POST { event, payload?, source? } → 按任务 triggers 规则匹配并唤醒
  if (p === '/api/events' && method === 'POST') {
    const b = (body || {}) as { event?: string; payload?: unknown; source?: string }
    const r = ingestEvent({ event: String(b.event || ''), payload: b.payload, source: b.source })
    return { status: r.ok ? 200 : 400, data: r }
  }

  // GitHub webhook 入口：按 X-GitHub-Event 归一化为 github.<event>.<action> 后投递
  if (p === '/api/webhooks/github' && method === 'POST') {
    const b = (body || {}) as Record<string, unknown>
    const headers: Record<string, unknown> = { ...(req.headers || {}) }
    if (!headers['x-github-event'] && b.github_event) headers['x-github-event'] = b.github_event
    const norm = normalizeGithubWebhook(headers, body)
    if (!norm) return { status: 400, data: { ok: false, error: 'missing X-GitHub-Event header' } }
    const r = ingestEvent({ event: norm.event, payload: norm.payload, source: 'github' })
    return { status: 200, data: { ...r, normalized: norm.event } }
  }

  // 多段任务子路由（决策门 / 记忆 / 建议）——放在单段 missionMatch 之前
  const gateResolveMatch = p.match(/^\/api\/missions\/([^/]+)\/gates\/resolve$/)
  if (gateResolveMatch && method === 'POST') {
    const mid = decodeURIComponent(gateResolveMatch[1])
    const b = (body || {}) as { gate_id?: string; gateId?: string; resolution?: string; reason?: string }
    const gateId = String(b.gate_id || b.gateId || '').trim()
    if (!gateId) return { status: 200, data: { ok: false, error: 'gate_id is required' } }
    const r = resolveGateAndWake(mid, gateId, String(b.resolution || ''), { reason: b.reason, by: 'user' })
    return { status: r.ok ? 200 : r.conflict ? 409 : 404, data: r }
  }

  const memoryOpMatch = p.match(/^\/api\/missions\/([^/]+)\/memory\/(upkeep|undo)$/)
  if (memoryOpMatch && method === 'POST') {
    const mid = decodeURIComponent(memoryOpMatch[1])
    const op = memoryOpMatch[2]
    if (op === 'undo') {
      const r = undoMemory(mid)
      return { status: r.ok ? 200 : 400, data: r }
    }
    const b = (body || {}) as { reason?: string }
    const r = await runMemoryUpkeep(mid, { reason: b.reason || '手动整理记忆' })
    return { status: r.ok ? 200 : 400, data: r }
  }

  const suggestionMatch = p.match(/^\/api\/missions\/([^/]+)\/suggestions\/([^/]+)\/(adopt|dismiss)$/)
  if (suggestionMatch && method === 'POST') {
    const mid = decodeURIComponent(suggestionMatch[1])
    const sid = decodeURIComponent(suggestionMatch[2])
    const r = suggestionMatch[3] === 'adopt' ? adoptSuggestion(mid, sid) : dismissSuggestion(mid, sid)
    return { status: r.ok ? 200 : 404, data: r }
  }

  const missionMatch = p.match(/^\/api\/missions\/([^/]+)(?:\/([a-z-]+))?$/)
  if (missionMatch) {
    const mid = decodeURIComponent(missionMatch[1])
    const action = missionMatch[2] || ''
    const m = loadMission(mid)
    if (!m) return { status: 404, data: { ok: false, error: 'mission not found' } }

    if (!action && method === 'GET') {
      return { status: 200, data: { mission: m, events: readEvents(mid, 300) } }
    }

    if (!action && method === 'PATCH') {
      const b = (body || {}) as Record<string, unknown>
      const patch: UpdateMissionPatch = {}
      if (b.title !== undefined) patch.title = String(b.title)
      if (b.objective !== undefined) patch.objective = String(b.objective)
      if (b.expert_id !== undefined) patch.expertId = b.expert_id ? String(b.expert_id) : null
      if (b.expertId !== undefined) patch.expertId = b.expertId ? String(b.expertId) : null
      if (Array.isArray(b.expert_ids)) patch.expertIds = b.expert_ids.map(String)
      else if (Array.isArray(b.expertIds)) patch.expertIds = b.expertIds.map(String)
      if (b.acceptance !== undefined) patch.acceptance = b.acceptance
      if (b.schedule !== undefined) patch.schedule = b.schedule
      if (b.budget !== undefined) patch.budget = b.budget
      if (b.permission_tier !== undefined) patch.permissionTier = b.permission_tier
      if (b.permissionTier !== undefined) patch.permissionTier = b.permissionTier
      if (b.workspace !== undefined) patch.workspace = b.workspace ? String(b.workspace) : null
      if (b.llm !== undefined) patch.llm = (b.llm as MissionLLM) || null
      if (Array.isArray(b.subgoals)) patch.subgoals = b.subgoals.map(String)
      if (b.milestones !== undefined) patch.milestones = b.milestones
      if (b.memory !== undefined) patch.memory = b.memory
      if (b.triggers !== undefined) patch.triggers = b.triggers
      const updated = updateMission(mid, patch)
      return { status: 200, data: { ok: true, mission: updated } }
    }

    if (!action && method === 'DELETE') {
      if (m.status === 'running') pauseMission(mid, 'deleted')
      deleteMission(mid)
      return { status: 200, data: { ok: true } }
    }

    if (action === 'events' && method === 'GET') {
      const limit = Number(q.limit) || 300
      return { status: 200, data: { events: readEvents(mid, limit) } }
    }

    if (action === 'activate' && method === 'POST') {
      return { status: 200, data: { ok: true, mission: activateMission(mid) } }
    }

    if (action === 'pause' && method === 'POST') {
      const b = (body || {}) as { reason?: string }
      return { status: 200, data: { ok: true, mission: pauseMission(mid, b.reason || 'paused by user') } }
    }

    if (action === 'resume' && method === 'POST') {
      return { status: 200, data: { ok: true, mission: resumeMission(mid) } }
    }

    if (action === 'respond' && method === 'POST') {
      const b = (body || {}) as { answer?: string }
      return { status: 200, data: { ok: true, mission: respondEscalation(mid, String(b.answer || '')) } }
    }

    if (action === 'run-now' && method === 'POST') {
      const r = await runMissionNow(mid)
      return {
        status: 200,
        data: { ok: true, ran: r.ran, skipped: r.skipped || '', mission: r.mission || loadMission(mid) },
      }
    }

    if (action === 'trigger' && method === 'POST') {
      const b = (body || {}) as { event?: string; payload?: unknown; source?: string }
      const r = triggerMission(mid, { event: b.event, payload: b.payload, source: b.source || 'webhook' })
      return { status: 200, data: r }
    }

    if (action === 'ask-answer' && method === 'POST') {
      const b = (body || {}) as { answer?: string; deny?: boolean; reason?: string }
      const r = answerAsk(mid, { answer: b.answer, deny: b.deny === true, reason: b.reason, by: 'user' })
      return { status: r.ok ? 200 : 400, data: r }
    }

    if (action === 'lookaround' && method === 'POST') {
      const r = await runLookAround(mid)
      return { status: r.ok ? 200 : 400, data: r }
    }

    if (action === 'cleanup' && method === 'POST') {
      const r = removeSubtaskWorkspace(m)
      return { status: r.ok ? 200 : r.kept ? 409 : 400, data: r }
    }

    return { status: 404, data: { ok: false, error: 'unknown mission action' } }
  }

  // 404
  return { status: 404, data: { error: 'not found', path: p } }
}

export { dispatch }
export type { DispatchRequest, DispatchResult }
