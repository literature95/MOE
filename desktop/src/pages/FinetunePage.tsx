import { useCallback, useEffect, useState } from 'react'
import { useResizablePanel } from '../hooks/useResizablePanel'
import { LEFT_PANEL_DEFAULT_WIDTH, LEFT_PANEL_MIN_WIDTH } from '../constants'
import ResizeHandle from '../components/ResizeHandle'
import NovelTrainPanel from '../components/NovelTrainPanel'
import {
  buildChatCorpusApi,
  buildCorpusApi,
  cancelTrainingApi,
  fetchChatCorpusStats,
  fetchDeaiProbe,
  fetchFinetuneProbe,
  fetchNovels,
  fetchTrainConfigPreview,
  fetchTrainJobs,
  fetchTrainLog,
  previewDeaiChunksApi,
  rewriteDeaiApi,
  startTrainingApi,
  type AdapterInfo,
  type DeaiEnvironment,
  type CorpusResult,
  type ExpertOption,
  type FinetuneEnvironment,
  type NovelRecord,
  type TrainJob,
} from '../api-finetune'

interface Props {
  visible: boolean
  onOpenDatabase?: () => void
}

type Section = 'train' | 'jobs' | 'novel'

const SECTIONS: Array<{ key: Section; label: string; hint: string }> = [
  { key: 'train', label: '微调训练', hint: '本地模型 · QLoRA' },
  { key: 'novel', label: '整章文风训练', hint: 'train-novel · bf16 LoRA' },
  { key: 'jobs', label: '任务与适配器', hint: '训练日志 / LoRA' },
]
const SELECTED_KEY = 'moe_database_selected_novels'

function loadSelected(): Set<string> {
  try {
    const raw = localStorage.getItem(SELECTED_KEY)
    const arr = raw ? (JSON.parse(raw) as string[]) : []
    return new Set(Array.isArray(arr) ? arr : [])
  } catch (_e) {
    return new Set()
  }
}

function shortPath(p: string | null, max = 80): string {
  if (!p) return '—'
  return p.length > max ? `…${p.slice(-max + 1)}` : p
}

async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text)
  } catch (_e) {
    /* 剪贴板不可用时忽略 */
  }
}

export default function FinetunePage({ visible, onOpenDatabase }: Props) {
  const { width: leftWidth, onResizeStart: onLeftResizeStart } = useResizablePanel({
    initialWidth: LEFT_PANEL_DEFAULT_WIDTH,
    minWidth: LEFT_PANEL_MIN_WIDTH,
    side: 'left',
  })
  const [section, setSection] = useState<Section>('train')
  const [env, setEnv] = useState<FinetuneEnvironment | null>(null)
  const [books, setBooks] = useState<NovelRecord[]>([])
  const [selected, setSelected] = useState<Set<string>>(() => loadSelected())
  const [adapters, setAdapters] = useState<AdapterInfo[]>([])
  const [jobs, setJobs] = useState<TrainJob[]>([])
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)

  const [corpusMode, setCorpusMode] = useState<'cpt' | 'sft'>('cpt')
  const [chunkChars, setChunkChars] = useState(2048)
  const [experts, setExperts] = useState<ExpertOption[]>([])
  const [expertId, setExpertId] = useState('')
  const [chatStats, setChatStats] = useState<{ sessions: number; pairs: number; chars: number } | null>(null)
  const [chatCorpus, setChatCorpus] = useState<CorpusResult | null>(null)
  const [deai, setDeai] = useState<DeaiEnvironment | null>(null)
  const [deaiInput, setDeaiInput] = useState('')
  const [deaiOutput, setDeaiOutput] = useState('')
  const [deaiInfo, setDeaiInfo] = useState('')
  const [deaiBusy, setDeaiBusy] = useState(false)
  const [corpus, setCorpus] = useState<CorpusResult | null>(null)
  const [yamlPreview, setYamlPreview] = useState('')
  const [baseModel, setBaseModel] = useState('')
  const [adapterName, setAdapterName] = useState('')
  const [epochs, setEpochs] = useState(1)
  const [lr, setLr] = useState(0.0002)
  const [seqLen, setSeqLen] = useState(2048)
  const [loraR, setLoraR] = useState(16)
  const [loraAlpha, setLoraAlpha] = useState(32)
  const [batchSize, setBatchSize] = useState(1)
  const [gradAccum, setGradAccum] = useState(8)
  const [logView, setLogView] = useState<{ job: TrainJob; log: string } | null>(null)

  const refresh = useCallback(async () => {
    try {
      const [probe, jobData, novelData, chatData, deaiData] = await Promise.all([
        fetchFinetuneProbe(), fetchTrainJobs(), fetchNovels(), fetchChatCorpusStats(), fetchDeaiProbe(),
      ])
      if (probe.ok && probe.env) {
        setEnv(probe.env)
        setBaseModel((prev) => prev || probe.env?.hfBaseModel || '')
      }
      if (deaiData.ok && deaiData.deai) setDeai(deaiData.deai)
      if (chatData.ok) {
        setChatStats(chatData.stats || null)
        setExperts(chatData.experts || [])
        setExpertId((prev) => prev || chatData.system?.expertId || '')
      }
      if (novelData.ok) {
        setBooks(novelData.books)
        setSelected(loadSelected())
      }
      setJobs(jobData.jobs || [])
      setAdapters(jobData.adapters || probe.adapters || [])
    } catch (e) {
      setNotice(`加载失败：${(e as Error).message}`)
    }
  }, [])

  useEffect(() => {
    if (visible) refresh()
  }, [visible, refresh])

  const hasRunning = jobs.some((j) => j.status === 'running' || j.status === 'queued')
  useEffect(() => {
    if (!visible || !hasRunning) return
    const timer = setInterval(() => {
      fetchTrainJobs()
        .then((r) => {
          if (r.ok) {
            setJobs(r.jobs || [])
            setAdapters(r.adapters || [])
          }
        })
        .catch(() => {})
    }, 2500)
    return () => clearInterval(timer)
  }, [visible, hasRunning])

  const flash = (msg: string) => {
    setNotice(msg)
    setTimeout(() => setNotice((cur) => (cur === msg ? '' : cur)), 5000)
  }

  const selectedBooks = books.filter((b) => selected.has(b.id))
  const corpusNovelIds = selected.size ? selectedBooks.map((b) => b.id) : books.map((b) => b.id)

  const doBuildCorpus = async () => {
    setBusy(true)
    const r = await buildCorpusApi({
      novelIds: corpusNovelIds,
      mode: 'cpt',
      chunkChars,
    })
    setBusy(false)
    setCorpus(r)
    setCorpusMode('cpt')
    setYamlPreview('')
    flash(
      r.ok
        ? `已生成 CPT 数据集 ${r.datasetName}（${r.chunks} 条 / ${r.chars} 字）`
        : r.error || '语料生成失败'
    )
  }

  const doBuildChatCorpus = async () => {
    setBusy(true)
    const r = await buildChatCorpusApi({ expertId: expertId || undefined })
    setBusy(false)
    setChatCorpus(r)
    flash(
      r.ok
        ? `已从真实对话生成 SFT 数据集 ${r.datasetName}（${r.pairs} 条）`
        : r.error || '对话语料生成失败'
    )
  }

  const useChatDatasetForTrain = () => {
    if (!chatCorpus?.ok) return
    setCorpus(chatCorpus)
    setCorpusMode('sft')
    setYamlPreview('')
    flash(`已切换训练数据集为 ${chatCorpus.datasetName}（SFT）`)
  }

  const doPreviewDeai = async () => {
    const r = await previewDeaiChunksApi({ text: deaiInput })
    setDeaiInfo(
      r.ok
        ? `Clean-Chunk 切为 ${r.chunks} 块 / ${r.chars} 字（每块约 320 字，逐块精修后原位还原空行）`
        : r.error || '切块预览失败'
    )
  }

  const doRewriteDeai = async () => {
    setDeaiBusy(true)
    const r = await rewriteDeaiApi({ text: deaiInput })
    setDeaiBusy(false)
    if (r.ok) {
      setDeaiOutput(r.text || '')
      setDeaiInfo(`已精修 ${r.chunks} 块 / ${r.chars} 字，耗时 ${((r.elapsedMs || 0) / 1000).toFixed(1)}s`)
    } else {
      setDeaiInfo([r.error, r.hint].filter(Boolean).join(' · '))
    }
  }

  const doPreviewYaml = async () => {
    const r = await fetchTrainConfigPreview({
      datasetName: corpus?.datasetName || 'moe_cpt_sample',
      datasetDir: corpus?.datasetDir || '',
      mode: corpus?.mode || corpusMode,
      baseModel: baseModel || env?.hfBaseModel,
      seqLen,
    })
    setYamlPreview(r.yaml || '')
  }

  const doTrain = async () => {
    if (!corpus?.ok || !corpus.datasetName || !corpus.datasetDir) {
      flash('请先生成 LLaMA-Factory 训练数据集')
      return
    }
    setBusy(true)
    const r = await startTrainingApi({
      datasetName: corpus.datasetName,
      datasetDir: corpus.datasetDir,
      baseModel: baseModel || env?.hfBaseModel || '',
      outputName: adapterName.trim() || `novel-${Date.now().toString(36)}`,
      mode: corpusMode,
      epochs,
      lr,
      seqLen,
      loraR,
      loraAlpha,
      batchSize,
      gradAccum,
    })
    setBusy(false)
    if (r.ok) {
      flash('LLaMA-Factory 训练任务已启动')
      setSection('jobs')
    } else flash(r.error || '启动失败')
    await refresh()
  }

  const openLog = async (job: TrainJob) => {
    const r = await fetchTrainLog(job.id)
    setLogView({ job, log: r.log || '' })
  }

  const cancelJob = async (job: TrainJob) => {
    const r = await cancelTrainingApi(job.id)
    flash(r.ok ? '已请求停止训练' : r.error || '取消失败')
    await refresh()
  }

  return (
    <div className="flex-1 flex overflow-hidden min-h-0" style={{ display: visible ? 'flex' : 'none' }}>
      <aside
        className="shrink-0 border-r relative flex flex-col overflow-hidden"
        style={{ width: leftWidth, borderColor: 'var(--border)', background: 'var(--bg-secondary)' }}
      >
        <ResizeHandle onMouseDown={onLeftResizeStart} />
        <div className="px-3 py-3 border-b shrink-0" style={{ borderColor: 'var(--border)' }}>
          <div className="text-sm font-medium">微调中心</div>
          <div className="text-[10px] mt-1 truncate" style={{ color: 'var(--text-tertiary)' }}>
            {env?.target ? `本地模型：${env.target.model}` : '未检测到本地部署模型'}
          </div>
        </div>
        <div className="flex-1 overflow-y-auto p-2 space-y-1">
          {SECTIONS.map((s) => {
            const on = section === s.key
            return (
              <button
                key={s.key}
                onClick={() => setSection(s.key)}
                className="w-full text-left px-2.5 py-2 rounded-lg transition-all"
                style={{ background: on ? 'var(--accent)' : 'transparent', color: on ? '#fff' : 'var(--text)' }}
              >
                <div className="text-xs font-medium">{s.label}</div>
                <div className="text-[10px] mt-0.5 truncate" style={{ color: on ? '#ffffffaa' : 'var(--text-tertiary)' }}>
                  {s.hint}
                </div>
              </button>
            )
          })}
        </div>
        {onOpenDatabase && (
          <div className="p-2 border-t" style={{ borderColor: 'var(--border)' }}>
            <button
              onClick={onOpenDatabase}
              className="w-full px-2.5 py-1.5 rounded-lg text-xs border"
              style={{ borderColor: 'var(--border)', color: 'var(--text)' }}
            >
              去小说库（{books.length} 本 / 已选 {selected.size}）
            </button>
          </div>
        )}
      </aside>

      <div className="flex-1 overflow-y-auto min-w-0">
        <div className="max-w-4xl mx-auto p-6 space-y-4">
          <div className="flex items-start justify-between gap-3">
            <div>
              <div className="text-base font-semibold">{SECTIONS.find((s) => s.key === section)?.label}</div>
              <div className="text-[11px] mt-1" style={{ color: 'var(--text-tertiary)' }}>
                {SECTIONS.find((s) => s.key === section)?.hint}
              </div>
            </div>
            <button
              onClick={refresh}
              className="px-2.5 py-1 rounded-lg text-xs border"
              style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
            >
              刷新
            </button>
          </div>

          {notice && (
            <div className="text-xs px-3 py-2 rounded-lg" style={{ background: 'var(--bg-secondary)', color: 'var(--text)' }}>
              {notice}
            </div>
          )}

          {section === 'train' && (
            <div className="space-y-4">
              <div className="p-4 rounded-xl border" style={{ borderColor: 'var(--border)', background: 'var(--bg-secondary)' }}>
                <div className="text-xs font-medium mb-2">本地微调目标（锁定）</div>
                {env?.target ? (
                  <div className="space-y-1 text-xs">
                    <div>{env.target.label} · <span className="font-medium">{env.target.model}</span></div>
                    <div style={{ color: 'var(--text-tertiary)' }}>GGUF：{shortPath(env.target.ggufPath)} {env.target.ggufSizeGb ? `(${env.target.ggufSizeGb} GB)` : ''}</div>
                    <div style={{ color: 'var(--text-tertiary)' }}>
                      显卡：{env.gpu ? `${env.gpu.name} · ${env.gpu.totalGb}GB（可用 ${env.gpu.freeGb}GB）` : '未检测到 NVIDIA GPU'}
                    </div>
                    <div className="text-[11px] pt-1" style={{ color: 'var(--text-secondary)' }}>{env.note}</div>
                  </div>
                ) : (
                  <div className="text-xs" style={{ color: 'var(--text-tertiary)' }}>未找到本地部署模型，请先在「模型 → 本机部署」完成部署。</div>
                )}
              </div>

              <div className="rounded-xl border overflow-hidden" style={{ borderColor: 'var(--border)' }}>
                <div className="px-3 py-2 text-xs font-medium border-b" style={{ borderColor: 'var(--border)', background: 'var(--bg-secondary)' }}>
                  环境检查 {env?.ready ? '· 可训练' : '· 需补齐前置条件'}
                </div>
                {(env?.checks || []).map((c) => (
                  <div key={c.id} className="px-3 py-2 text-xs border-b last:border-b-0 flex items-start gap-2" style={{ borderColor: 'var(--border)' }}>
                    <span style={{ color: c.ok ? '#16a34a' : '#dc2626' }}>{c.ok ? '✓' : '✗'}</span>
                    <div className="min-w-0 flex-1">
                      <div>{c.label}</div>
                      <div className="text-[10px] break-all" style={{ color: 'var(--text-tertiary)' }}>{c.detail}</div>
                      {!c.ok && c.fix && (
                        <div className="text-[10px] mt-0.5" style={{ color: 'var(--text-secondary)' }}>建议：{c.fix}</div>
                      )}
                    </div>
                  </div>
                ))}
              </div>

              {env && !env.ready && (
                <div className="p-3 rounded-xl border space-y-2" style={{ borderColor: 'var(--border)', background: 'var(--bg-secondary)' }}>
                  <div className="text-xs font-medium">一键安装训练依赖</div>
                  <div className="text-[11px] break-all font-mono" style={{ color: 'var(--text-secondary)' }}>{env.installCommand}</div>
                  <button onClick={() => copyText(env.installCommand)} className="px-2.5 py-1 rounded-lg text-[11px] border" style={{ borderColor: 'var(--border)' }}>
                    复制命令
                  </button>
                </div>
              )}

              <div className="p-4 rounded-xl border space-y-3" style={{ borderColor: 'var(--border)' }}>
                <div className="text-xs font-medium flex items-center justify-between gap-2">
                  <span>① 先训练 CPT · 小说正文继续预训练</span>
                  {onOpenDatabase && (
                    <button onClick={onOpenDatabase} className="text-[11px] underline" style={{ color: 'var(--accent)' }}>
                      管理小说库
                    </button>
                  )}
                </div>
                <div className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                  语料来源：{selected.size ? `已勾选 ${selected.size} 本` : `全部 ${books.length} 本`}
                  {books.length === 0 && '（小说库为空，请先在「数据库」导入 txt）'}
                </div>
                <div className="flex flex-wrap gap-3 items-center text-xs">
                  <label className="flex items-center gap-1.5">
                    块字数
                    <input
                      type="number"
                      value={chunkChars}
                      onChange={(e) => setChunkChars(Number(e.target.value) || 2048)}
                      className="w-20 px-2 py-1 rounded border text-xs"
                      style={{ borderColor: 'var(--border)', background: 'var(--bg)' }}
                    />
                  </label>
                </div>
                <div className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                  CPT：按块写成 txt，每行一条文档，dataset_info.json 映射 prompt=text；先让模型学习小说文风、设定与叙事节奏。对话与指令积累足够后再做 SFT。
                </div>
                <div className="flex flex-wrap gap-2 items-center">
                  <button
                    disabled={busy || books.length === 0}
                    onClick={doBuildCorpus}
                    className="px-3 py-1.5 rounded-lg text-xs text-white"
                    style={{ background: 'var(--accent)' }}
                  >
                    生成 CPT 数据集
                  </button>
                  <button
                    onClick={doPreviewYaml}
                    className="px-3 py-1.5 rounded-lg text-xs border"
                    style={{ borderColor: 'var(--border)' }}
                  >
                    查看训练 YAML
                  </button>
                </div>
                {corpus && (
                  <div className="space-y-1.5 text-[11px] break-all" style={{ color: 'var(--text-secondary)' }}>
                    {corpus.ok
                      ? `✓ 当前训练数据集：${corpus.datasetName}（${corpusMode.toUpperCase()}）· ${corpus.chunks || corpus.pairs || 0} 条 · ${(corpus.chars || 0).toLocaleString()} 字 · ${shortPath(corpus.dataPath || '', 140)}`
                      : corpus.error}
                    {corpus.ok && !!corpus.sample && (
                      <details>
                        <summary className="cursor-pointer">预览首条样本</summary>
                        <pre className="mt-1.5 p-2 rounded-lg border overflow-auto max-h-48 text-[10px] whitespace-pre-wrap" style={{ borderColor: 'var(--border)', background: 'var(--bg-secondary)' }}>
                          {JSON.stringify(corpus.sample, null, 2)}
                        </pre>
                      </details>
                    )}
                  </div>
                )}
                {yamlPreview && (
                  <pre className="p-2 rounded-lg border overflow-auto max-h-48 text-[10px] whitespace-pre" style={{ borderColor: 'var(--border)', background: 'var(--bg-secondary)' }}>
                    {yamlPreview}
                  </pre>
                )}
              </div>

              <div className="p-4 rounded-xl border space-y-3" style={{ borderColor: 'var(--border)' }}>
                <div className="text-xs font-medium">② 后续对话积累 · 转 SFT 指令微调数据</div>
                <div className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                  {chatStats
                    ? `真实会话 ${chatStats.sessions} 个 · 可用轮次 ${chatStats.pairs} 条 · ${chatStats.chars.toLocaleString()} 字`
                    : '正在统计真实对话语料…'}
                </div>
                <div className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                  只抽取干净的 user → assistant 轮次（自动排除工具调用、图片、错误与中断回复）；system 取咱们的内化专家，产出 LLaMA-Factory OpenAI messages 格式。等积累足够再切到 SFT 训练。
                </div>
                <div className="flex flex-wrap gap-2 items-center">
                  <label className="flex items-center gap-1.5 text-xs">
                    system 专家
                    <select
                      value={expertId}
                      onChange={(e) => setExpertId(e.target.value)}
                      className="px-2 py-1 rounded-lg border text-xs"
                      style={{ borderColor: 'var(--border)', background: 'var(--bg)' }}
                    >
                      {experts.length === 0 && <option value="">默认专家</option>}
                      {experts.map((e) => (
                        <option key={e.id} value={e.id}>{e.name}</option>
                      ))}
                    </select>
                  </label>
                  <button
                    disabled={busy}
                    onClick={doBuildChatCorpus}
                    className="px-3 py-1.5 rounded-lg text-xs border"
                    style={{ borderColor: 'var(--border)' }}
                  >
                    生成对话 SFT 数据集
                  </button>
                </div>
                {chatCorpus && (
                  <div className="space-y-1.5 text-[11px] break-all" style={{ color: 'var(--text-secondary)' }}>
                    {chatCorpus.ok
                      ? `✓ 已生成 ${chatCorpus.datasetName} · ${chatCorpus.pairs || 0} 条 messages 样本`
                      : chatCorpus.error}
                    {chatCorpus.ok && (
                      <div className="flex flex-wrap items-center gap-3">
                        <button onClick={useChatDatasetForTrain} className="underline" style={{ color: 'var(--accent)' }}>
                          切换为当前训练数据集（SFT）
                        </button>
                        {!!chatCorpus.sample && (
                          <details>
                            <summary className="cursor-pointer">预览首条样本</summary>
                            <pre className="mt-1.5 p-2 rounded-lg border overflow-auto max-h-48 text-[10px] whitespace-pre-wrap" style={{ borderColor: 'var(--border)', background: 'var(--bg-secondary)' }}>
                              {JSON.stringify(chatCorpus.sample, null, 2)}
                            </pre>
                          </details>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>

              <div className="p-4 rounded-xl border space-y-3" style={{ borderColor: 'var(--border)' }}>
                <div className="text-xs font-medium">③ LLaMA-Factory QLoRA 训练参数</div>
                <div className="grid grid-cols-2 md:grid-cols-3 gap-3 text-xs">
                  {[
                    ['HF 原权重（基座）', baseModel, setBaseModel, 'text'],
                    ['适配器名称', adapterName, setAdapterName, 'text'],
                    ['epochs', epochs, (v: string) => setEpochs(Number(v) || 1), 'number'],
                    ['学习率 lr', lr, (v: string) => setLr(Number(v) || 0.0002), 'number'],
                    ['cutoff_len', seqLen, (v: string) => setSeqLen(Number(v) || 2048), 'number'],
                    ['LoRA r', loraR, (v: string) => setLoraR(Number(v) || 16), 'number'],
                    ['LoRA alpha', loraAlpha, (v: string) => setLoraAlpha(Number(v) || 32), 'number'],
                    ['batch size', batchSize, (v: string) => setBatchSize(Number(v) || 1), 'number'],
                    ['梯度累积', gradAccum, (v: string) => setGradAccum(Number(v) || 8), 'number'],
                  ].map(([label, value, setter, type]) => (
                    <label key={String(label)} className="block">
                      <div className="text-[11px] mb-1" style={{ color: 'var(--text-secondary)' }}>{String(label)}</div>
                      <input
                        type={String(type)}
                        value={String(value)}
                        onChange={(e) => (setter as (v: string) => void)(e.target.value)}
                        className="w-full px-2 py-1.5 rounded-lg border text-xs"
                        style={{ borderColor: 'var(--border)', background: 'var(--bg)' }}
                      />
                    </label>
                  ))}
                </div>
                <button
                  disabled={busy || !corpus?.ok || !env?.ready || hasRunning}
                  onClick={doTrain}
                  className="px-3 py-1.5 rounded-lg text-xs text-white"
                  style={{ background: 'var(--accent)' }}
                >
                  {busy ? '提交中…' : hasRunning ? '已有任务运行中' : '开始 LLaMA-Factory 微调'}
                </button>
                <div className="text-[10px]" style={{ color: 'var(--text-tertiary)' }}>
                  4GB 显存建议 cutoff_len 1024~2048、batch 1、梯度累积 8；生成 python -m llamafactory.cli train 配置并后台运行，可在「任务与适配器」查看日志。
                </div>
              </div>

              <div className="p-4 rounded-xl border space-y-3" style={{ borderColor: 'var(--border)' }}>
                <div className="text-xs font-medium">④ 去 AI 味精修 · Qwen3.5-4B-Novel-DeAI（本地 LoRA）</div>
                {deai && (
                  <div className="space-y-1.5 text-[11px] break-all" style={{ color: 'var(--text-secondary)' }}>
                    <div>
                      LoRA 状态：{deai.loraReady
                        ? `已就绪（${deai.loraSizeMb} MB · ${shortPath(deai.loraPath, 90)}）`
                        : `未下载 · ${deai.loraFile}（约 130MB）`}
                    </div>
                    {!deai.loraReady && (
                      <div className="text-[10px]" style={{ color: 'var(--text-tertiary)' }}>
                        下载地址：{deai.downloadUrl}
                      </div>
                    )}
                    <div className="text-[10px] break-all font-mono" style={{ color: 'var(--text-tertiary)' }}>
                      {deai.launchCommand}
                    </div>
                    <button onClick={() => copyText(deai.launchCommand)} className="px-2 py-0.5 rounded text-[10px] border" style={{ borderColor: 'var(--border)' }}>
                      复制启动命令
                    </button>
                  </div>
                )}
                <div className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                  由其他大模型写初稿，再用 Clean-Chunk 切成约 320 字独立块、逐块彻底重铸语序与对白口吻，原位还原空行排版；保留剧情、人物与数值。
                </div>
                <textarea
                  value={deaiInput}
                  onChange={(e) => setDeaiInput(e.target.value)}
                  rows={5}
                  placeholder="粘贴 AI 初稿正文…"
                  className="w-full px-2 py-1.5 rounded-lg border text-xs"
                  style={{ borderColor: 'var(--border)', background: 'var(--bg)' }}
                />
                <div className="flex flex-wrap gap-2 items-center">
                  <button
                    disabled={!deaiInput.trim()}
                    onClick={doPreviewDeai}
                    className="px-3 py-1.5 rounded-lg text-xs border"
                    style={{ borderColor: 'var(--border)' }}
                  >
                    预览切块
                  </button>
                  <button
                    disabled={deaiBusy || !deaiInput.trim()}
                    onClick={doRewriteDeai}
                    className="px-3 py-1.5 rounded-lg text-xs text-white"
                    style={{ background: 'var(--accent)' }}
                  >
                    {deaiBusy ? '精修中…' : '开始去 AI 味'}
                  </button>
                  {deaiOutput && (
                    <button onClick={() => copyText(deaiOutput)} className="text-[11px] underline" style={{ color: 'var(--accent)' }}>
                      复制结果
                    </button>
                  )}
                </div>
                {deaiInfo && (
                  <div className="text-[11px] break-all" style={{ color: 'var(--text-secondary)' }}>{deaiInfo}</div>
                )}
                {deaiOutput && (
                  <textarea
                    value={deaiOutput}
                    readOnly
                    rows={6}
                    className="w-full px-2 py-1.5 rounded-lg border text-xs"
                    style={{ borderColor: 'var(--border)', background: 'var(--bg-secondary)' }}
                  />
                )}
              </div>
            </div>
          )}

          {section === 'novel' && (
            <NovelTrainPanel books={books} selected={selected} onOpenDatabase={onOpenDatabase} />
          )}

          {section === 'jobs' && (
            <div className="space-y-4">
              <div className="rounded-xl border overflow-hidden" style={{ borderColor: 'var(--border)' }}>
                <div className="px-3 py-2 text-xs font-medium border-b" style={{ borderColor: 'var(--border)', background: 'var(--bg-secondary)' }}>
                  训练任务
                </div>
                {jobs.length === 0 && (
                  <div className="px-3 py-6 text-center text-xs" style={{ color: 'var(--text-tertiary)' }}>还没有训练任务</div>
                )}
                {jobs.map((job) => (
                  <div key={job.id} className="px-3 py-2.5 text-xs border-b last:border-b-0 flex items-center gap-3" style={{ borderColor: 'var(--border)' }}>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="font-medium">{String(job.options.outputName || job.id)}</span>
                        <span className="text-[10px] px-1.5 py-0.5 rounded" style={{ background: 'var(--bg-secondary)' }}>
                          {job.status}
                        </span>
                      </div>
                      <div className="text-[10px] mt-0.5 truncate" style={{ color: 'var(--text-tertiary)' }}>
                        {job.progress || job.createdAt}
                      </div>
                    </div>
                    <button onClick={() => openLog(job)} className="text-[11px]">日志</button>
                    {(job.status === 'running' || job.status === 'queued') && (
                      <button onClick={() => cancelJob(job)} className="text-[11px]" style={{ color: '#dc2626' }}>停止</button>
                    )}
                  </div>
                ))}
              </div>

              <div className="rounded-xl border overflow-hidden" style={{ borderColor: 'var(--border)' }}>
                <div className="px-3 py-2 text-xs font-medium border-b" style={{ borderColor: 'var(--border)', background: 'var(--bg-secondary)' }}>
                  LoRA 适配器（{adapters.length}）
                </div>
                {adapters.length === 0 && (
                  <div className="px-3 py-6 text-center text-xs" style={{ color: 'var(--text-tertiary)' }}>训练完成后会显示在这里</div>
                )}
                {adapters.map((a) => (
                  <div key={a.name} className="px-3 py-2.5 text-xs border-b last:border-b-0 space-y-1.5" style={{ borderColor: 'var(--border)' }}>
                    <div className="flex items-center justify-between">
                      <span className="font-medium">{a.name}</span>
                      <span style={{ color: 'var(--text-tertiary)' }}>{a.sizeMb} MB · {a.hasGguf ? 'GGUF 就绪' : 'safetensors'}</span>
                    </div>
                    <div className="text-[10px] break-all font-mono" style={{ color: 'var(--text-secondary)' }}>{a.launchCommand}</div>
                    <button onClick={() => copyText(a.launchCommand)} className="px-2 py-0.5 rounded text-[10px] border" style={{ borderColor: 'var(--border)' }}>
                      复制加载命令
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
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
              <div className="text-sm font-medium">训练日志 · {String(logView.job.options.outputName || logView.job.id)} ({logView.job.status})</div>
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
