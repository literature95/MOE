import { useEffect, useRef, useState } from 'react'
import {
  fetchOcrConfig,
  fetchOcrStatus,
  runOcr,
  saveOcrConfig,
  type OcrConfig,
  type OcrStatus,
} from '../../api-ocr'

// 内置 OCR：Xiaomi-OCR-0 本地推理。配置 + 连通性 + 直接识别图片。
const TASKS = [
  { value: 'page', label: '整页 Markdown' },
  { value: 'text', label: '纯文本' },
  { value: 'table', label: '表格' },
  { value: 'formula', label: '公式' },
  { value: 'vqa', label: '视觉问答' },
] as const

export function OcrTab() {
  const [config, setConfig] = useState<OcrConfig | null>(null)
  const [status, setStatus] = useState<OcrStatus | null>(null)
  const [message, setMessage] = useState('')
  const [task, setTask] = useState<string>('page')
  const [question, setQuestion] = useState('')
  const [result, setResult] = useState('')
  const [busy, setBusy] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)

  const refresh = () => {
    fetchOcrConfig().then(setConfig).catch((e: Error) => setMessage(e.message))
    fetchOcrStatus().then(setStatus).catch(() => setStatus(null))
  }

  useEffect(() => {
    refresh()
  }, [])

  const patch = (p: Partial<OcrConfig>) => setConfig((c) => (c ? { ...c, ...p } : c))

  const onSave = async () => {
    if (!config) return
    setBusy(true)
    setMessage('')
    try {
      const saved = await saveOcrConfig(config)
      setConfig(saved)
      setMessage('已保存')
      refresh()
    } catch (e) {
      setMessage('保存失败：' + (e instanceof Error ? e.message : String(e)))
    } finally {
      setBusy(false)
    }
  }

  const onPick = async (file?: File) => {
    if (!file) return
    setBusy(true)
    setMessage('')
    setResult('')
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result || ''))
        reader.onerror = () => reject(new Error('读取图片失败'))
        reader.readAsDataURL(file)
      })
      const r = await runOcr({
        image_base64: dataUrl,
        task,
        question: task === 'vqa' ? question : undefined,
      })
      if (r.error) setMessage('识别失败：' + r.error)
      else {
        setResult(r.text)
        setMessage(`识别完成（${r.elapsed_ms}ms）`)
      }
    } catch (e) {
      setMessage('识别失败：' + (e instanceof Error ? e.message : String(e)))
    } finally {
      setBusy(false)
    }
  }

  const inputStyle = {
    background: 'var(--bg-secondary)',
    border: '1px solid var(--border)',
    color: 'var(--text)',
  }

  return (
    <div className="space-y-3">
      <div className="text-xs font-medium">Xiaomi-OCR-0 本地识别</div>
      <div className="text-[10px] leading-relaxed" style={{ color: 'var(--text-tertiary)' }}>
        图片只在本地处理，不上传云端。需要先启动本机推理服务（SGLang / vLLM，或 Ollama），
        再在这里填写端点并测试。模型未就绪时 OCR 工具会给出安装提示，不影响其他功能。
      </div>

      <div
        className="px-3 py-2 rounded-lg border text-[11px]"
        style={{ borderColor: 'var(--border)', background: 'var(--card-bg)' }}
      >
        <div className="flex items-center justify-between">
          <span>本地服务状态</span>
          <span style={{ color: status?.reachable ? '#4dab7c' : 'var(--text-tertiary)' }}>
            {status?.reachable ? '● 就绪' : '○ 未连接'}
          </span>
        </div>
        {status?.hint && (
          <div className="mt-1.5 font-mono text-[10px] break-all" style={{ color: 'var(--text-tertiary)' }}>
            {status.hint}
          </div>
        )}
      </div>

      {config && (
        <div className="space-y-2">
          <div>
            <div className="text-[10px] mb-1" style={{ color: 'var(--text-tertiary)' }}>后端</div>
            <select
              className="w-full text-xs px-2 py-1.5 rounded-lg"
              style={inputStyle}
              value={config.backend}
              onChange={(e) =>
                patch({
                  backend: e.target.value as 'openai' | 'ollama',
                  model:
                    e.target.value === 'ollama'
                      ? 'longwayxu/xiaomi-ocr-0:bf16'
                      : 'SeerRay-Lab/Xiaomi-OCR-0',
                  baseUrl: e.target.value === 'ollama' ? 'http://127.0.0.1:11434/v1' : 'http://127.0.0.1:8000/v1',
                })
              }
            >
              <option value="openai">SGLang / vLLM（OpenAI 兼容 /v1）</option>
              <option value="ollama">Ollama（/api/generate）</option>
            </select>
          </div>
          <div>
            <div className="text-[10px] mb-1" style={{ color: 'var(--text-tertiary)' }}>端点（仅本机）</div>
            <input
              className="w-full text-xs px-2 py-1.5 rounded-lg font-mono"
              style={inputStyle}
              value={config.baseUrl}
              onChange={(e) => patch({ baseUrl: e.target.value })}
            />
          </div>
          <div>
            <div className="text-[10px] mb-1" style={{ color: 'var(--text-tertiary)' }}>模型</div>
            <input
              className="w-full text-xs px-2 py-1.5 rounded-lg font-mono"
              style={inputStyle}
              value={config.model}
              onChange={(e) => patch({ model: e.target.value })}
            />
          </div>
          <div className="flex gap-2">
            <div className="flex-1">
              <div className="text-[10px] mb-1" style={{ color: 'var(--text-tertiary)' }}>最大输出 token</div>
              <input
                type="number"
                className="w-full text-xs px-2 py-1.5 rounded-lg"
                style={inputStyle}
                value={config.maxTokens}
                onChange={(e) => patch({ maxTokens: Number(e.target.value) })}
              />
            </div>
            <div className="flex-1">
              <div className="text-[10px] mb-1" style={{ color: 'var(--text-tertiary)' }}>温度</div>
              <input
                type="number"
                step="0.1"
                className="w-full text-xs px-2 py-1.5 rounded-lg"
                style={inputStyle}
                value={config.temperature}
                onChange={(e) => patch({ temperature: Number(e.target.value) })}
              />
            </div>
          </div>
          <button
            disabled={busy}
            onClick={() => void onSave()}
            className="w-full py-1.5 rounded-lg text-xs text-white disabled:opacity-50"
            style={{ background: 'var(--accent)' }}
          >
            保存配置
          </button>
        </div>
      )}

      <div className="pt-2 border-t" style={{ borderColor: 'var(--border)' }}>
        <div className="text-xs font-medium mb-2">识别图片</div>
        <div className="flex gap-2">
          <select
            className="flex-1 text-xs px-2 py-1.5 rounded-lg"
            style={inputStyle}
            value={task}
            onChange={(e) => setTask(e.target.value)}
          >
            {TASKS.map((t) => (
              <option key={t.value} value={t.value}>{t.label}</option>
            ))}
          </select>
          <button
            disabled={busy}
            onClick={() => fileRef.current?.click()}
            className="px-3 py-1.5 rounded-lg text-xs text-white disabled:opacity-50"
            style={{ background: 'var(--accent)' }}
          >
            选择图片
          </button>
          <input
            ref={fileRef}
            type="file"
            accept="image/*"
            className="hidden"
            onChange={(e) => void onPick(e.target.files?.[0])}
          />
        </div>
        {task === 'vqa' && (
          <input
            className="w-full mt-2 text-xs px-2 py-1.5 rounded-lg"
            style={inputStyle}
            placeholder="输入要问的问题"
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
          />
        )}
        {result && (
          <textarea
            readOnly
            value={result}
            className="w-full mt-2 text-xs px-2 py-2 rounded-lg font-mono"
            style={{ ...inputStyle, minHeight: 140 }}
          />
        )}
        {message && (
          <div className="text-[10px] mt-1.5 break-all" style={{ color: 'var(--text-tertiary)' }}>
            {message}
          </div>
        )}
      </div>
    </div>
  )
}
