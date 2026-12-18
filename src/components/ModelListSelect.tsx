import { useEffect, useRef, useState } from 'react'
import { Check, ChevronDown, RotateCw } from 'lucide-react'
import { fetchModelList, type ProviderModelOption } from '../api'
import { formatModelName } from '../utils/modelName'

export interface ModelListSelectProps {
  provider: string
  providerLabel?: string
  baseUrl: string
  apiKey: string
  value: string
  onChange: (model: string) => void
  /** 下拉列表为空/未选择时按钮上的文字 */
  placeholder?: string
}

/**
 * 模型选择器：点击后向提供商 /models 接口获取可用模型，
 * 按提供商分组展示（显示名 + 当前项 ✓），也支持切换为手动输入模型 ID。
 */
export function ModelListSelect({
  provider,
  providerLabel,
  baseUrl,
  apiKey,
  value,
  onChange,
  placeholder = '未选择',
}: ModelListSelectProps) {
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [models, setModels] = useState<ProviderModelOption[]>([])
  const [manual, setManual] = useState(false)
  const [fetchedKey, setFetchedKey] = useState('')
  const rootRef = useRef<HTMLDivElement>(null)
  const requestSeq = useRef(0)
  const key = `${provider}|${baseUrl}|${apiKey}`

  useEffect(() => {
    // 提供商 / Base URL / API Key 变化后，旧列表失效
    setModels([])
    setFetchedKey('')
    setError('')
    setOpen(false)
  }, [key])

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [open])

  const loadModels = async (force = false) => {
    if (!force && fetchedKey === key && models.length > 0) return
    if (!baseUrl.trim()) {
      setError('请先填写 Base URL')
      return
    }
    const seq = ++requestSeq.current
    setLoading(true)
    setError('')
    try {
      const res = await fetchModelList({
        provider,
        base_url: baseUrl.trim(),
        api_key: apiKey.trim(),
      })
      if (seq !== requestSeq.current) return
      if (!res.ok) {
        setModels([])
        setError(res.error || '获取模型列表失败')
      } else {
        setModels(res.models || [])
        setFetchedKey(key)
      }
    } catch (e: unknown) {
      if (seq !== requestSeq.current) return
      setModels([])
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      if (seq === requestSeq.current) setLoading(false)
    }
  }

  const handleToggle = () => {
    if (manual) return
    const next = !open
    setOpen(next)
    if (next) void loadModels()
  }

  const selected = models.find((m) => m.id === value)
  const display = value ? selected?.name || formatModelName(value) : placeholder

  if (manual) {
    return (
      <div className="flex gap-1.5">
        <input
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder="输入模型 ID，如 deepseek-chat"
          className="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg border text-xs"
          style={{ background: 'var(--bg)', color: 'var(--text)', borderColor: 'var(--border)' }}
        />
        <button
          type="button"
          onClick={() => {
            setManual(false)
            setOpen(true)
            void loadModels()
          }}
          className="shrink-0 px-2.5 py-1.5 rounded-lg text-xs"
          style={{ background: 'var(--bg-secondary)', color: 'var(--text-secondary)' }}
        >
          列表
        </button>
      </div>
    )
  }

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        onClick={handleToggle}
        className="w-full px-2.5 py-1.5 rounded-lg border text-xs text-left flex items-center gap-1"
        style={{ background: 'var(--bg)', color: value ? 'var(--text)' : 'var(--text-tertiary)', borderColor: 'var(--border)' }}
        title={value || undefined}
      >
        <span className="flex-1 min-w-0 truncate">{display}</span>
        <ChevronDown size={14} style={{ color: 'var(--text-tertiary)' }} />
      </button>

      {open && (
        <div
          className="absolute left-0 right-0 top-full mt-1 z-50 rounded-xl border shadow-xl overflow-hidden"
          style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}
        >
          <div
            className="px-3 pt-2 pb-1 text-left text-[11px]"
            style={{ color: 'var(--text-tertiary)' }}
          >
            {(providerLabel || provider || 'models').toLowerCase()}
          </div>
          <div className="max-h-56 overflow-y-auto pb-1">
            {loading ? (
              <div
                className="flex items-center gap-1.5 px-3 py-2 text-xs"
                style={{ color: 'var(--text-tertiary)' }}
              >
                <RotateCw size={12} className="animate-spin" />
                获取模型列表中…
              </div>
            ) : error ? (
              <div className="px-3 py-2 text-xs space-y-1.5">
                <div className="break-all" style={{ color: 'var(--danger)' }}>
                  {error}
                </div>
                <button
                  type="button"
                  onClick={() => void loadModels(true)}
                  className="px-2 py-1 rounded-lg text-[11px] text-white"
                  style={{ background: 'var(--accent)' }}
                >
                  重试
                </button>
              </div>
            ) : models.length === 0 ? (
              <div className="px-3 py-2 text-xs" style={{ color: 'var(--text-tertiary)' }}>
                暂无模型
              </div>
            ) : (
              models.map((m) => {
                const active = m.id === value
                return (
                  <button
                    key={m.id}
                    type="button"
                    title={m.id}
                    onClick={() => {
                      onChange(m.id)
                      setOpen(false)
                    }}
                    className="w-full px-3 py-2 text-xs text-left flex items-center gap-2 hover:bg-[var(--bg-secondary)]"
                    style={{ color: 'var(--text)' }}
                  >
                    <span className="flex-1 min-w-0 truncate">{m.name || m.id}</span>
                    {active && <Check size={14} className="shrink-0" style={{ color: 'var(--text)' }} />}
                  </button>
                )
              })
            )}
          </div>
          <div
            className="flex items-center justify-between px-3 py-1.5 border-t text-[11px]"
            style={{ borderColor: 'var(--border)', color: 'var(--text-tertiary)' }}
          >
            <button
              type="button"
              onClick={() => void loadModels(true)}
              disabled={loading}
              className="hover:opacity-70 disabled:opacity-40"
            >
              刷新列表
            </button>
            <button
              type="button"
              onClick={() => {
                setManual(true)
                setOpen(false)
              }}
              className="hover:opacity-70"
            >
              手动输入
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
