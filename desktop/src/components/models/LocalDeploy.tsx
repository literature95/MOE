import { useCallback, useEffect, useState } from 'react'
import { Check, Copy, Download, Play, Square } from 'lucide-react'
import { type AppConfig } from '../../store'
import { upsertModelGroup } from '../../utils/modelConfig'
import {
  deployLocalModel,
  fetchLocalProbe,
  fetchPortableProbe,
  startPortableServer,
  stopLocalRuntime,
  stopPortableServer,
  type LocalHardware,
  type LocalModelOption,
  type LocalRuntimeStatus,
  type PortableRuntimeStatus,
} from '../../api-local-model'

interface Props {
  config: AppConfig
  setConfig: (c: Partial<AppConfig>) => void
}

const PURPOSE_LABEL: Record<LocalModelOption['purpose'], string> = {
  chat: '对话',
  vision: '视觉',
  embed: '向量',
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false)
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    } catch {
      setCopied(false)
    }
  }
  return (
    <button
      onClick={() => void copy()}
      className="shrink-0 p-1 rounded hover:opacity-70"
      title="复制"
      style={{ color: 'var(--text-tertiary)' }}
    >
      {copied ? <Check size={12} /> : <Copy size={12} />}
    </button>
  )
}

function HardwareCard({ hw }: { hw: LocalHardware }) {
  const rows: Array<[string, string]> = [
    ['GPU', hw.gpu ? `${hw.gpu.name} · ${hw.gpu.vramGb} GB 显存` : '未检测到 NVIDIA GPU'],
    ['CUDA', hw.cudaVersion ? `UMD ${hw.cudaVersion} · SM ${hw.gpu?.computeCap || '-'}` : '—'],
    ['CPU', `${hw.cpu} · ${hw.logicalCores} 线程`],
    ['内存', `${hw.totalMemGb} GB（可用 ${hw.freeMemGb} GB）`],
    ['磁盘', `${hw.diskFreeGb} GB 可用`],
  ]
  return (
    <div className="p-3 rounded-xl space-y-1.5" style={{ background: 'var(--card-bg)', border: '1px solid var(--border)' }}>
      <div className="text-xs font-medium">本机硬件画像</div>
      {rows.map(([k, v]) => (
        <div key={k} className="flex items-center gap-2 text-[11px]">
          <span className="w-12 shrink-0" style={{ color: 'var(--text-tertiary)' }}>{k}</span>
          <span style={{ color: 'var(--text-secondary)' }}>{v}</span>
        </div>
      ))}
    </div>
  )
}

export function LocalDeploy({ config, setConfig }: Props) {
  const [hw, setHw] = useState<LocalHardware | null>(null)
  const [models, setModels] = useState<LocalModelOption[]>([])
  const [runtime, setRuntime] = useState<LocalRuntimeStatus | null>(null)
  const [installCommand, setInstallCommand] = useState('')
  const [portable, setPortable] = useState<PortableRuntimeStatus | null>(null)
  const [portableContext, setPortableContext] = useState(16384)
  const [busy, setBusy] = useState<string | null>(null)
  const [message, setMessage] = useState('')

  const refresh = useCallback(async () => {
    try {
      const r = await fetchLocalProbe()
      if (!r.ok) throw new Error(r.error || '探测失败')
      setHw(r.hardware || null)
      setModels(r.models || [])
      setRuntime(r.runtime || null)
      setInstallCommand(r.installCommand || '')
      const pr = await fetchPortableProbe().catch(() => null)
      if (pr?.ok) setPortable(pr.runtime || null)
    } catch (e) {
      setMessage(errMsg(e))
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  /** 把本机模型写入统一的模型列表，并选中它作为当前使用的模型 */
  const addToModelList = (
    tag: string,
    endpoint: string,
    provider = 'ollama',
    label = 'Ollama 本机'
  ) => {
    const { models: next, id } = upsertModelGroup(config.models, {
      tempId: `model-${provider}-${tag}-${Date.now()}`,
      provider,
      label,
      baseUrl: endpoint,
      apiKey: 'local',
      model: tag,
      models: [tag],
      capabilities: ['tool_calling'],
      category: 'local',
    })
    setConfig({ models: next, activeModelId: id })
  }

  const onDeploy = async (m: LocalModelOption) => {
    setBusy(m.tag)
    setMessage('')
    try {
      const r = await deployLocalModel(m.tag)
      if (!r.ok) throw new Error(r.error || '部署失败')
      if (m.purpose === 'chat') addToModelList(r.apiModel, r.endpoint)
      setMessage(`已部署 ${m.tag}${m.purpose === 'chat' ? '，已加入模型列表并设为当前使用' : ''}`)
      await refresh()
    } catch (e) {
      setMessage(errMsg(e))
    } finally {
      setBusy(null)
    }
  }

  const onStop = async () => {
    setBusy('stop')
    setMessage('')
    try {
      const r = await stopLocalRuntime()
      setMessage(r.ok ? '已停止 MoE 启动的本地服务' : r.error || '停止失败')
      await refresh()
    } catch (e) {
      setMessage(errMsg(e))
    } finally {
      setBusy(null)
    }
  }

  const onPortableStart = async () => {
    setBusy('portable')
    setMessage('')
    try {
      const r = await startPortableServer({ context: portableContext })
      if (!r.ok) throw new Error(r.error || '启动失败')
      addToModelList(r.model, r.endpoint, 'llama-cpp', '免安装 llama.cpp')
      setMessage(`已免安装加载 ${r.model}，已加入模型列表并设为当前使用`)
      await refresh()
    } catch (e) {
      setMessage(errMsg(e))
    } finally {
      setBusy(null)
    }
  }

  const onPortableStop = async () => {
    setBusy('portable-stop')
    setMessage('')
    try {
      const r = await stopPortableServer()
      setMessage(r.ok ? '已停止免安装 llama.cpp 服务' : r.error || '停止失败')
      await refresh()
    } catch (e) {
      setMessage(errMsg(e))
    } finally {
      setBusy(null)
    }
  }

  const cardStyle = {
    background: 'var(--card-bg)',
    border: '1px solid var(--border)',
  }
  const activeEntry = config.models.find((m) => m.id === config.activeModelId)

  return (
    <div className="space-y-4">
      {hw && <HardwareCard hw={hw} />}

      <div className="p-3 rounded-xl space-y-1.5" style={cardStyle}>
        <div className="flex items-center gap-2">
          <span className="text-xs font-medium">Ollama 运行时</span>
          <span
            className="text-[10px] px-1.5 py-0.5 rounded"
            style={{
              background: runtime?.running ? 'var(--accent)' : 'var(--bg-secondary)',
              color: runtime?.running ? '#fff' : 'var(--text-tertiary)',
            }}
          >
            {runtime?.running ? '运行中' : runtime?.installed ? '未启动' : '未安装'}
          </span>
          {runtime?.managedPid && (
            <button
              onClick={() => void onStop()}
              disabled={busy !== null}
              className="ml-auto flex items-center gap-1 px-2 py-1 rounded-lg text-[10px]"
              style={{ background: 'var(--bg-secondary)', color: 'var(--text)' }}
            >
              <Square size={10} /> 停止
            </button>
          )}
        </div>
        <div className="text-[10px]" style={{ color: 'var(--text-tertiary)' }}>
          端点 <code className="font-mono">{runtime?.endpoint || 'http://127.0.0.1:11434/v1'}</code>
          {runtime?.models?.length ? ` · 已拉取 ${runtime.models.length} 个模型` : ''}
        </div>
        {!runtime?.installed && installCommand && (
          <div className="mt-1">
            <div className="text-[10px]" style={{ color: 'var(--text-tertiary)' }}>
              安装后点右侧「探测」刷新状态：
            </div>
            <div
              className="mt-1 flex items-center gap-2 px-2 py-1.5 rounded-lg font-mono text-[10px]"
              style={{ background: 'var(--bg)', border: '1px solid var(--border)' }}
            >
              <code className="flex-1 break-all" style={{ color: 'var(--text-secondary)' }}>
                {installCommand}
              </code>
              <CopyButton text={installCommand} />
            </div>
          </div>
        )}
        {runtime?.installed && (
          <button
            onClick={() => void refresh()}
            className="mt-1 flex items-center gap-1 px-2 py-1 rounded-lg text-[10px]"
            style={{ background: 'var(--bg-secondary)', color: 'var(--text)' }}
          >
            <Play size={10} /> 重新探测
          </button>
        )}
      </div>

      {portable && (portable.installed || portable.models.length > 0) && (
        <div className="p-3 rounded-xl space-y-1.5" style={cardStyle}>
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-xs font-medium">免安装 llama.cpp</span>
            <span
              className="text-[10px] px-1.5 py-0.5 rounded"
              style={{
                background: portable.running ? 'var(--accent)' : 'var(--bg-secondary)',
                color: portable.running ? '#fff' : 'var(--text-tertiary)',
              }}
            >
              {portable.running ? '已运行' : portable.installed ? '就绪' : '缺运行时'}
            </span>
            {activeEntry?.provider === 'llama-cpp' && portable.activeModel && activeEntry.model === portable.activeModel && (
              <span className="text-[10px] px-1.5 py-0.5 rounded text-white" style={{ background: 'var(--accent)' }}>
                当前使用
              </span>
            )}
            <button
              onClick={() => void onPortableStart()}
              disabled={busy !== null || !portable.installed}
              className="ml-auto flex items-center gap-1 px-2 py-1 rounded-lg text-[10px] text-white disabled:opacity-40"
              style={{ background: 'var(--accent)' }}
            >
              <Play size={10} />
              {busy === 'portable' ? '加载中…' : portable.running ? '使用此模型' : '免安装加载'}
            </button>
            {portable.managedPid && (
              <button
                onClick={() => void onPortableStop()}
                disabled={busy !== null}
                className="flex items-center gap-1 px-2 py-1 rounded-lg text-[10px]"
                style={{ background: 'var(--bg-secondary)', color: 'var(--text)' }}
              >
                <Square size={10} /> 停止
              </button>
            )}
          </div>
          <div className="text-[10px]" style={{ color: 'var(--text-tertiary)' }}>
            {portable.root} · 端点 <code className="font-mono">http://127.0.0.1:8080/v1</code>
          </div>
          {portable.models.length > 0 && (
            <div className="text-[10px]" style={{ color: 'var(--text-secondary)' }}>
              模型：{portable.models.join('、')}
              {portable.mmproj.length ? ` · 视觉：${portable.mmproj.join('、')}` : ''}
            </div>
          )}
          <div className="flex items-center gap-2 text-[10px]" style={{ color: 'var(--text-tertiary)' }}>
            <span>上下文</span>
            <input
              type="number"
              min={2048}
              max={65536}
              step={2048}
              value={portableContext}
              onChange={(e) => setPortableContext(Number(e.target.value) || 16384)}
              className="w-24 px-1.5 py-0.5 rounded border text-[10px]"
              style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
            />
            <span>token（4GB 显存建议 16384）</span>
          </div>
        </div>
      )}

      <div>
        <div className="text-xs font-medium">可部署模型</div>
        <div className="text-[10px] mt-1" style={{ color: 'var(--text-tertiary)' }}>
          按本机显存与内存计算；「全显存」模型可完全放进 GPU，「混合卸载」会借用内存、速度略慢。
        </div>
        <div className="mt-2 space-y-2">
          {models.map((m) => {
            const installed = runtime?.models?.some((x) => x === m.tag || x.startsWith(m.tag + ':'))
            const status = m.fitsVram ? '全显存' : m.needsOffload ? '混合卸载' : '内存不足'
            return (
              <div key={m.tag} className="p-3 rounded-xl space-y-1.5" style={cardStyle}>
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-xs font-medium">{m.label}</span>
                  <span
                    className="text-[10px] px-1.5 py-0.5 rounded"
                    style={{ background: 'var(--bg-secondary)', color: 'var(--text-tertiary)' }}
                  >
                    {PURPOSE_LABEL[m.purpose]}
                  </span>
                  {m.recommended && (
                    <span
                      className="text-[10px] px-1.5 py-0.5 rounded text-white"
                      style={{ background: 'var(--accent)' }}
                    >
                      推荐
                    </span>
                  )}
                  {activeEntry?.provider === 'ollama' &&
                    (activeEntry.model === m.tag || activeEntry.model.startsWith(m.tag + ':')) && (
                      <span
                        className="text-[10px] px-1.5 py-0.5 rounded text-white"
                        style={{ background: 'var(--accent)' }}
                      >
                        当前使用
                      </span>
                    )}
                  <span className="text-[10px]" style={{ color: 'var(--text-tertiary)' }}>
                    ~{m.sizeGb} GB · {status} · {m.context}
                  </span>
                  <button
                    onClick={() => void onDeploy(m)}
                    disabled={busy !== null || !runtime?.installed}
                    className="ml-auto flex items-center gap-1 px-2 py-1 rounded-lg text-[10px] text-white disabled:opacity-40"
                    style={{ background: m.recommended ? 'var(--accent)' : 'var(--text-tertiary)' }}
                  >
                    <Download size={11} />
                    {busy === m.tag
                      ? '部署中…'
                      : installed && m.purpose === 'chat'
                        ? '使用此模型'
                        : installed
                          ? '已就绪'
                          : '一键部署'}
                  </button>
                </div>
                <div className="text-[10px] leading-relaxed" style={{ color: 'var(--text-tertiary)' }}>
                  {m.reason}
                </div>
                <code className="block text-[10px] font-mono" style={{ color: 'var(--text-secondary)' }}>
                  {m.tag}
                </code>
                {m.hfRepo && (
                  <div
                    className="flex items-center gap-2 px-2 py-1 rounded-lg font-mono text-[10px]"
                    style={{ background: 'var(--bg)', border: '1px solid var(--border)' }}
                  >
                    <span className="flex-1 truncate" style={{ color: 'var(--text-tertiary)' }}>
                      HF · {m.hfRepo}
                      {m.hfFile ? ` / ${m.hfFile}` : ''}
                    </span>
                    <CopyButton
                      text={
                        'https://hf-mirror.com/' +
                        m.hfRepo +
                        (m.hfFile ? `/resolve/main/${m.hfFile}` : '')
                      }
                    />
                  </div>
                )}
              </div>
            )
          })}
        </div>
      </div>

      {message && (
        <div className="text-[11px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
          {message}
        </div>
      )}
    </div>
  )
}
