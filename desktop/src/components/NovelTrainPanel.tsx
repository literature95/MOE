// 整章文风训练面板（train-novel 规范）：项目 → 清洗切窗 → 命题反推 → bf16 LoRA 训练。
// 数据工程与硬件门槛都在后端；这里只做展示与触发，显存不足时明确提示而不是偷偷降 4bit。
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  cancelNovelJobApi,
  cancelNovelPremiseApi,
  createNovelProjectApi,
  deleteNovelProjectApi,
  fetchNovelJobLog,
  fetchNovelState,
  prepareNovelApi,
  startNovelPremiseApi,
  startNovelTrainApi,
  type NovelState,
  type NovelTrainJob,
} from '../api-finetune'

interface Props {
  books: Array<{ id: string; title: string }>
  selected: Set<string>
  onOpenDatabase?: () => void
}

const PROJECT_KEY = 'moe_novel_project_id'
const MODEL_KEY = 'moe_novel_model_key'

async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text)
  } catch (_e) {
    /* 剪贴板不可用时忽略 */
  }
}

export default function NovelTrainPanel({ books, selected, onOpenDatabase }: Props) {
  const [state, setState] = useState<NovelState | null>(null)
  const [projectId, setProjectId] = useState<string>(() => localStorage.getItem(PROJECT_KEY) || '')
  const [modelKey, setModelKey] = useState<string>(() => localStorage.getItem(MODEL_KEY) || '4b')
  const [newName, setNewName] = useState('')
  const [mode, setMode] = useState<'sft' | 'cpt'>('sft')
  const [preset, setPreset] = useState('quick')
  const [runName, setRunName] = useState('')
  const [force, setForce] = useState(false)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [passageMax, setPassageMax] = useState(6000)
  const [passageMin, setPassageMin] = useState(4000)
  const [contextChars, setContextChars] = useState(600)
  const [baseUrl, setBaseUrl] = useState('http://127.0.0.1:8080/v1')
  const [premiseModel, setPremiseModel] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [logView, setLogView] = useState<{ job: NovelTrainJob; log: string } | null>(null)
  const pollRef = useRef(false)

  const flash = (msg: string) => {
    setNotice(msg)
    setTimeout(() => setNotice((cur) => (cur === msg ? '' : cur)), 6000)
  }

  const load = useCallback(async (pid: string, mk: string) => {
    try {
      const s = await fetchNovelState(pid || undefined, mk)
      if (!s.ok) {
        setNotice(s.error || '加载失败')
        return
      }
      setState(s)
      if (!pid && s.projects.length) {
        setProjectId(s.projects[0].id)
        localStorage.setItem(PROJECT_KEY, s.projects[0].id)
      }
      if (pid && !s.projects.some((p) => p.id === pid)) {
        setProjectId('')
        localStorage.removeItem(PROJECT_KEY)
      }
    } catch (e) {
      setNotice(`加载失败：${(e as Error).message}`)
    }
  }, [])

  useEffect(() => {
    load(projectId, modelKey)
  }, [load, projectId, modelKey])

  const premiseRunning = state?.premiseStatus.state === 'running'
  const hasRunning = !!state?.jobs.some((j) => j.status === 'running' || j.status === 'queued')
  useEffect(() => {
    if (!premiseRunning && !hasRunning) return
    const timer = setInterval(() => {
      if (pollRef.current) return
      pollRef.current = true
      load(projectId, modelKey).finally(() => {
        pollRef.current = false
      })
    }, 2500)
    return () => clearInterval(timer)
  }, [premiseRunning, hasRunning, load, projectId, modelKey])

  const changeModel = (mk: string) => {
    setModelKey(mk)
    localStorage.setItem(MODEL_KEY, mk)
  }

  const pickProject = (id: string) => {
    setProjectId(id)
    if (id) localStorage.setItem(PROJECT_KEY, id)
    else localStorage.removeItem(PROJECT_KEY)
  }

  const novelIds = selected.size ? [...selected] : books.map((b) => b.id)

  const doCreateProject = async () => {
    setBusy(true)
    const r = await createNovelProjectApi({ name: newName.trim(), novelIds })
    setBusy(false)
    if (r.ok && r.project) {
      pickProject(r.project.id)
      setNewName('')
      flash(`已新建项目「${r.project.name}」（${r.project.novelIds.length} 本）`)
    } else flash(r.error || '新建项目失败')
  }

  const doDeleteProject = async () => {
    if (!projectId) return
    setBusy(true)
    const r = await deleteNovelProjectApi(projectId)
    setBusy(false)
    if (r.ok) {
      pickProject('')
      flash('已删除项目及其样本、命题与运行记录')
    } else flash(r.error || '删除失败')
  }

  const doPrepare = async () => {
    if (!projectId) {
      flash('请先新建或选择一个项目')
      return
    }
    setBusy(true)
    const r = await prepareNovelApi({ projectId, passageMax, passageMin, contextChars })
    setBusy(false)
    if (r.ok && r.stats) {
      flash(`已切出训练 ${r.stats.trainSamples} 条 / 验证 ${r.stats.evalSamples} 条（命题 ${r.stats.withPremise}/${r.stats.passages}）`)
    } else flash(r.error || '清洗切窗失败')
    await load(projectId, modelKey)
  }

  const doStartPremise = async () => {
    if (!projectId) {
      flash('请先新建或选择一个项目')
      return
    }
    setBusy(true)
    const r = await startNovelPremiseApi({
      projectId,
      baseUrl: baseUrl.trim() || undefined,
      apiKey: apiKey.trim() || undefined,
      model: premiseModel.trim() || undefined,
    })
    setBusy(false)
    flash(r.ok ? `已开始反推命题，共 ${r.pending} 段待写` : r.error || '无法启动命题反推')
    await load(projectId, modelKey)
  }

  const doCancelPremise = async () => {
    const r = await cancelNovelPremiseApi(projectId)
    flash(r.ok ? '已请求停止命题反推' : r.error || '没有在跑的任务')
  }

  const doStartTrain = async () => {
    if (!projectId) {
      flash('请先新建或选择一个项目')
      return
    }
    setBusy(true)
    const r = await startNovelTrainApi({
      projectId,
      mode,
      preset,
      modelKey,
      runName: runName.trim() || undefined,
      force,
    })
    setBusy(false)
    if (r.ok && r.job) {
      flash(`已启动 ${mode.toUpperCase()} 训练（${preset} · ${r.job.modelName}）`)
      await load(projectId, modelKey)
    } else flash(r.error || '启动训练失败')
  }

  const doCancelJob = async (job: NovelTrainJob) => {
    const r = await cancelNovelJobApi(job.id)
    flash(r.ok ? '已请求停止训练（断点保留）' : r.error || '取消失败')
    await load(projectId, modelKey)
  }

  const openLog = async (job: NovelTrainJob) => {
    const r = await fetchNovelJobLog(job.id)
    setLogView({ job, log: r.log || '' })
  }

  const gate = state?.gate
  const prepared = state?.prepared
  const stats = prepared?.ok ? prepared.stats : undefined
  const sample = prepared?.ok ? prepared.sample : undefined
  const premiseStatus = state?.premiseStatus
  const canTrain = !!prepared?.ok && !!gate && (gate.ok || (force && !!gate.gpu)) && !hasRunning
  const activePreset = state?.presets.find((p) => p.id === preset)
  const activeModel = state?.models.find((m) => m.id === modelKey)

  return (
    <div className="space-y-4">
      {notice && (
        <div className="text-xs px-3 py-2 rounded-lg" style={{ background: 'var(--bg-secondary)', color: 'var(--text)' }}>
          {notice}
        </div>
      )}

      <div className="p-4 rounded-xl border space-y-3" style={{ borderColor: 'var(--border)' }}>
        <div className="text-xs font-medium flex items-center justify-between gap-2">
          <span>整章文风训练 · train-novel 规范</span>
          {onOpenDatabase && (
            <button onClick={onOpenDatabase} className="text-[11px] underline" style={{ color: 'var(--accent)' }}>
              管理小说库
            </button>
          )}
        </div>
        <div className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
          一个项目放一本目标长篇（或同一作者的几本），不同题材不要混训。产出「命题 → 一整章 4000–6500 字」样本，
          用 Unsloth bf16 LoRA 训练，挂到 llama-server 后按命题写整章。
        </div>
        <div className="flex flex-wrap items-end gap-2 text-xs">
          <label className="block">
            <div className="text-[11px] mb-1" style={{ color: 'var(--text-secondary)' }}>项目</div>
            <select
              value={projectId}
              onChange={(e) => pickProject(e.target.value)}
              className="px-2 py-1.5 rounded-lg border text-xs min-w-[200px]"
              style={{ borderColor: 'var(--border)', background: 'var(--bg)' }}
            >
              <option value="">未选择</option>
              {(state?.projects || []).map((p) => (
                <option key={p.id} value={p.id}>{p.name}（{p.novelIds.length} 本）</option>
              ))}
            </select>
          </label>
          <label className="block">
            <div className="text-[11px] mb-1" style={{ color: 'var(--text-secondary)' }}>
              新建项目（用{selected.size ? `已勾选 ${selected.size} 本` : `全部 ${books.length} 本`}）
            </div>
            <input
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="项目名，如：雨夜书店"
              className="px-2 py-1.5 rounded-lg border text-xs w-48"
              style={{ borderColor: 'var(--border)', background: 'var(--bg)' }}
            />
          </label>
          <button
            disabled={busy || books.length === 0}
            onClick={doCreateProject}
            className="px-3 py-1.5 rounded-lg text-xs border"
            style={{ borderColor: 'var(--border)' }}
          >
            新建项目
          </button>
          {projectId && (
            <button onClick={doDeleteProject} className="px-2 py-1.5 rounded-lg text-[11px]" style={{ color: '#dc2626' }}>
              删除项目
            </button>
          )}
        </div>
      </div>

      <div className="p-4 rounded-xl border space-y-3" style={{ borderColor: 'var(--border)' }}>
        <div className="text-xs font-medium">① 清洗原文 + 整章切窗</div>
        <div className="flex flex-wrap gap-3 items-center text-xs">
          <label className="flex items-center gap-1.5">
            每段上限
            <input
              type="number"
              value={passageMax}
              onChange={(e) => setPassageMax(Number(e.target.value) || 6000)}
              className="w-20 px-2 py-1 rounded border text-xs"
              style={{ borderColor: 'var(--border)', background: 'var(--bg)' }}
            />
          </label>
          <label className="flex items-center gap-1.5">
            短章合并下限
            <input
              type="number"
              value={passageMin}
              onChange={(e) => setPassageMin(Number(e.target.value) || 4000)}
              className="w-20 px-2 py-1 rounded border text-xs"
              style={{ borderColor: 'var(--border)', background: 'var(--bg)' }}
            />
          </label>
          <label className="flex items-center gap-1.5">
            前情字数
            <input
              type="number"
              value={contextChars}
              onChange={(e) => setContextChars(Number(e.target.value) || 600)}
              className="w-20 px-2 py-1 rounded border text-xs"
              style={{ borderColor: 'var(--border)', background: 'var(--bg)' }}
            />
          </label>
          <button
            disabled={busy || !projectId}
            onClick={doPrepare}
            className="px-3 py-1.5 rounded-lg text-xs text-white"
            style={{ background: 'var(--accent)' }}
          >
            清洗并切样本
          </button>
        </div>
        <div className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
          去掉网址/广告/求月票/本章完/作者的话/页码，接回硬换行，合并重复行与重复章节，统一中文标点；
          分隔线记为场景切换，切点优先落在分隔线 → 时间跳转 → 句末，不切在对话中间；
          不到 300 条时再按约 4300 字切第二遍，结尾留约 5% 做验证。
        </div>
        {stats && (
          <div className="space-y-1.5 text-[11px]" style={{ color: 'var(--text-secondary)' }}>
            <div>
              训练 {stats.trainSamples} 条 · 验证 {stats.evalSamples} 条 · 段落 {stats.passages} 段 · 有命题 {stats.withPremise} 段
            </div>
            {stats.books.map((b) => (
              <div key={b.book} className="break-all" style={{ color: 'var(--text-tertiary)' }}>
                《{b.book}》{b.chars.toLocaleString()} 字 · {b.chapters || '不分章'} 章 · 分隔线 {b.sceneBreaks} · 训练 {b.train} / 验证 {b.eval} · 去杂行 {b.junkLines} · 合并行 {b.mergedLines} · 重复章 {b.duplicateChapters}
              </div>
            ))}
            {sample && (
              <details>
                <summary className="cursor-pointer">预览首条样本</summary>
                <pre className="mt-1.5 p-2 rounded-lg border overflow-auto max-h-64 text-[10px] whitespace-pre-wrap" style={{ borderColor: 'var(--border)', background: 'var(--bg-secondary)' }}>
                  {'【system】\n' + sample.instruction + '\n\n【user】\n' + sample.input + '\n\n【assistant】\n' + sample.output.slice(0, 600) + (sample.output.length > 600 ? '\n…' : '')}
                </pre>
              </details>
            )}
          </div>
        )}
        {prepared && !prepared.ok && (
          <div className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>{prepared.error}</div>
        )}
      </div>

      <div className="p-4 rounded-xl border space-y-3" style={{ borderColor: 'var(--border)' }}>
        <div className="text-xs font-medium">② 命题反推（把正文还原成写作命题）</div>
        <div className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
          {premiseStatus && premiseStatus.state !== 'idle'
            ? `${premiseStatus.state === 'running' ? '进行中' : premiseStatus.state === 'done' ? '已完成' : premiseStatus.state === 'failed' ? '失败' : '已停止'} · ${premiseStatus.done}/${premiseStatus.total} · ${premiseStatus.detail}`
            : `共 ${state?.premise.total || 0} 段，已有命题 ${state?.premise.withPremise || 0} 段，待写 ${state?.premise.pending || 0} 段`}
        </div>
        <div className="flex flex-wrap gap-2 items-end text-xs">
          <label className="block">
            <div className="text-[11px] mb-1" style={{ color: 'var(--text-secondary)' }}>OpenAI 兼容端点</div>
            <input
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              className="px-2 py-1.5 rounded-lg border text-xs w-60"
              style={{ borderColor: 'var(--border)', background: 'var(--bg)' }}
            />
          </label>
          <label className="block">
            <div className="text-[11px] mb-1" style={{ color: 'var(--text-secondary)' }}>模型名（云端必填）</div>
            <input
              value={premiseModel}
              onChange={(e) => setPremiseModel(e.target.value)}
              placeholder="本地可留空"
              className="px-2 py-1.5 rounded-lg border text-xs w-40"
              style={{ borderColor: 'var(--border)', background: 'var(--bg)' }}
            />
          </label>
          <label className="block">
            <div className="text-[11px] mb-1" style={{ color: 'var(--text-secondary)' }}>API Key（可选）</div>
            <input
              type="password"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              className="px-2 py-1.5 rounded-lg border text-xs w-40"
              style={{ borderColor: 'var(--border)', background: 'var(--bg)' }}
            />
          </label>
          <button
            disabled={busy || !projectId || !stats || premiseRunning}
            onClick={doStartPremise}
            className="px-3 py-1.5 rounded-lg text-xs text-white"
            style={{ background: 'var(--accent)' }}
          >
            {premiseRunning ? '反推中…' : '开始反推命题'}
          </button>
          {premiseRunning && (
            <button onClick={doCancelPremise} className="px-2 py-1.5 rounded-lg text-[11px]" style={{ color: '#dc2626' }}>
              停止
            </button>
          )}
        </div>
        <div className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
          每段正文约 3000–4800 token，本地 llama-server 请用 -c 6144 以上；提示词与上游一致（60–150 字，写清人物、地点、事件、情绪与停顿处），
          结果按正文 id 存在项目里，重新切窗不会丢。有命题的样本才学得会「按命题写整章」。
        </div>
      </div>

      <div className="p-4 rounded-xl border space-y-3" style={{ borderColor: 'var(--border)' }}>
        <div className="text-xs font-medium">③ 训练（Unsloth bf16 LoRA · seq 6144）</div>
        <div className="flex flex-wrap gap-3 items-end text-xs">
          <label className="block">
            <div className="text-[11px] mb-1" style={{ color: 'var(--text-secondary)' }}>数据</div>
            <select
              value={mode}
              onChange={(e) => setMode(e.target.value === 'cpt' ? 'cpt' : 'sft')}
              className="px-2 py-1.5 rounded-lg border text-xs"
              style={{ borderColor: 'var(--border)', background: 'var(--bg)' }}
            >
              <option value="sft">SFT 整章命题（推荐）</option>
              <option value="cpt">CPT 原文浸泡</option>
            </select>
          </label>
          <label className="block">
            <div className="text-[11px] mb-1" style={{ color: 'var(--text-secondary)' }}>基座</div>
            <select
              value={modelKey}
              onChange={(e) => changeModel(e.target.value)}
              className="px-2 py-1.5 rounded-lg border text-xs"
              style={{ borderColor: 'var(--border)', background: 'var(--bg)' }}
            >
              {(state?.models || []).map((m) => (
                <option key={m.id} value={m.id}>{m.label}（约 {m.vramGb}GB 显存）</option>
              ))}
            </select>
          </label>
          <label className="block">
            <div className="text-[11px] mb-1" style={{ color: 'var(--text-secondary)' }}>预设</div>
            <select
              value={preset}
              onChange={(e) => setPreset(e.target.value)}
              className="px-2 py-1.5 rounded-lg border text-xs"
              style={{ borderColor: 'var(--border)', background: 'var(--bg)' }}
            >
              {(state?.presets || []).map((p) => (
                <option key={p.id} value={p.id}>{p.label}（rank {p.rank}{p.steps ? ` · 约 ${p.steps} 步` : ''}）</option>
              ))}
            </select>
          </label>
          <label className="block">
            <div className="text-[11px] mb-1" style={{ color: 'var(--text-secondary)' }}>运行名（可选）</div>
            <input
              value={runName}
              onChange={(e) => setRunName(e.target.value)}
              placeholder="如：yuye-sft"
              className="px-2 py-1.5 rounded-lg border text-xs w-36"
              style={{ borderColor: 'var(--border)', background: 'var(--bg)' }}
            />
          </label>
        </div>
        {activePreset && (
          <div className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
            {activePreset.summary} 每 {activePreset.earlyStop ? '1/8 步验证，验证 loss 连续两次不降即早停并回最低一版' : '1/8 步存断点'}；
            超长样本直接丢弃不截断。
          </div>
        )}
        {gate && (
          <div
            className="p-3 rounded-lg border text-[11px] space-y-1"
            style={{ borderColor: 'var(--border)', background: 'var(--bg-secondary)', color: 'var(--text-secondary)' }}
          >
            <div>
              显卡：{gate.gpu ? `${gate.gpu.name} · ${gate.gpu.totalGb}GB（可用 ${gate.gpu.freeGb}GB）` : '未检测到 NVIDIA GPU'}
              {' · '}需要约 {gate.needGb}GB（{gate.modelLabel} bf16 LoRA）
            </div>
            <div style={{ color: gate.ok ? '#16a34a' : '#dc2626' }}>{gate.ok ? '✓ 显存满足' : `✗ ${gate.reasons.join('；')}`}</div>
            <div>{gate.hint}</div>
            {!gate.ok && gate.gpu && (
              <label className="flex items-center gap-1.5 pt-1">
                <input type="checkbox" checked={force} onChange={(e) => setForce(e.target.checked)} />
                仍要尝试（大概率爆显存，不推荐）
              </label>
            )}
          </div>
        )}
        <div className="flex flex-wrap gap-2 items-center">
          <button
            disabled={busy || !canTrain}
            onClick={doStartTrain}
            className="px-3 py-1.5 rounded-lg text-xs text-white"
            style={{ background: 'var(--accent)', opacity: canTrain ? 1 : 0.5 }}
          >
            {hasRunning ? '已有任务运行中' : `开始 ${mode.toUpperCase()} 训练`}
          </button>
          <span className="text-[10px]" style={{ color: 'var(--text-tertiary)' }}>
            {state?.trainNovelDir
              ? `训练环境：pixi（${state.trainNovelDir}）`
              : '训练环境：未设置 MOE_TRAIN_NOVEL_DIR，直接用 python 执行（需自备 unsloth/trl/torch 环境）'}
          </span>
        </div>
        {activeModel && (
          <div className="text-[10px]" style={{ color: 'var(--text-tertiary)' }}>{activeModel.summary}</div>
        )}
      </div>

      <div className="rounded-xl border overflow-hidden" style={{ borderColor: 'var(--border)' }}>
        <div className="px-3 py-2 text-xs font-medium border-b" style={{ borderColor: 'var(--border)', background: 'var(--bg-secondary)' }}>
          整章训练运行（{state?.jobs.length || 0}）
        </div>
        {(state?.jobs.length || 0) === 0 && (
          <div className="px-3 py-6 text-center text-xs" style={{ color: 'var(--text-tertiary)' }}>还没有整章训练运行</div>
        )}
        {(state?.jobs || []).map((job) => (
          <div key={job.id} className="px-3 py-2.5 text-xs border-b last:border-b-0 space-y-1.5" style={{ borderColor: 'var(--border)' }}>
            <div className="flex items-center gap-2">
              <span className="font-medium">{job.runName}</span>
              <span className="text-[10px] px-1.5 py-0.5 rounded" style={{ background: 'var(--bg-secondary)' }}>
                {job.mode.toUpperCase()} · {job.preset} · {job.modelName.replace('unsloth/', '')} · {job.status}
              </span>
              <span className="flex-1" />
              <button onClick={() => openLog(job)} className="text-[11px]">日志</button>
              {(job.status === 'running' || job.status === 'queued') && (
                <button onClick={() => doCancelJob(job)} className="text-[11px]" style={{ color: '#dc2626' }}>停止</button>
              )}
            </div>
            <div className="text-[10px] truncate" style={{ color: 'var(--text-tertiary)' }}>
              {job.progress || job.error || job.createdAt} · {job.runtime === 'pixi' ? 'pixi' : 'python'} · {job.outputDir}
            </div>
            {job.launchCommand && (
              <div className="space-y-1">
                <pre className="text-[10px] whitespace-pre-wrap break-all font-mono p-2 rounded-lg border" style={{ borderColor: 'var(--border)', background: 'var(--bg-secondary)', color: 'var(--text-secondary)' }}>{job.launchCommand}</pre>
                <button onClick={() => copyText(job.launchCommand || '')} className="px-2 py-0.5 rounded text-[10px] border" style={{ borderColor: 'var(--border)' }}>
                  复制加载命令
                </button>
              </div>
            )}
          </div>
        ))}
      </div>

      {logView && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-6"
          style={{ background: 'rgba(0,0,0,0.45)' }}
          onClick={() => setLogView(null)}
        >
          <div
            className="w-full max-w-2xl max-h-[80vh] flex flex-col rounded-xl border overflow-hidden"
            style={{ borderColor: 'var(--border)', background: 'var(--bg)' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-4 py-3 border-b flex items-center justify-between" style={{ borderColor: 'var(--border)' }}>
              <div className="text-sm font-medium">训练日志 · {logView.job.runName} ({logView.job.status})</div>
              <button onClick={() => setLogView(null)} className="text-xs px-2 py-1 rounded border" style={{ borderColor: 'var(--border)' }}>关闭</button>
            </div>
            <pre className="flex-1 overflow-auto p-4 text-[11px] font-mono whitespace-pre-wrap break-all select-text">
              {logView.log || '（暂无日志）'}
            </pre>
          </div>
        </div>
      )}
    </div>
  )
}
