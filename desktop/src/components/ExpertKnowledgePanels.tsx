// 专家 · 知识底座：顶部折叠面板（录入原始材料 sources → notes、Wiki 体检报告与安全修复）
import { useEffect, useState } from 'react'
import {
  healthcheckExpertWikiApi,
  ingestExpertRawApi,
  type ExpertLLMRequest,
  type WikiHealthResult,
} from '../api-experts'

interface Props {
  expertId: string
  llm?: ExpertLLMRequest
  panel: 'ingest' | 'health' | null
  onReload: () => Promise<void>
  onOpenDoc: (path: string) => void
  onClose: () => void
  setMessage: (s: string) => void
}

const BTN =
  'px-2.5 py-1.5 rounded-lg text-xs transition-colors disabled:opacity-50 cursor-pointer border'
const BTN_GHOST =
  'px-2 py-1 rounded-md text-[11px] transition-colors disabled:opacity-50 cursor-pointer'
const INPUT = 'w-full px-2.5 py-1.5 rounded-lg text-xs border outline-none'
const INPUT_STYLE = {
  background: 'var(--bg)',
  borderColor: 'var(--border)',
  color: 'var(--text)',
}

export default function ExpertKnowledgePanels({
  expertId,
  llm,
  panel,
  onReload,
  onOpenDoc,
  onClose,
  setMessage,
}: Props) {
  const [busy, setBusy] = useState<string | null>(null)
  const [health, setHealth] = useState<WikiHealthResult | null>(null)
  const [ingName, setIngName] = useState('')
  const [ingContent, setIngContent] = useState('')
  const [useLLM, setUseLLM] = useState(false)

  const run = async (key: string, fn: () => Promise<void>) => {
    setBusy(key)
    setMessage('')
    try {
      await fn()
    } catch (e) {
      setMessage('操作失败：' + (e instanceof Error ? e.message : String(e)))
    } finally {
      setBusy(null)
    }
  }

  const doIngest = () =>
    run('ingest', async () => {
      if (!ingContent.trim()) throw new Error('请粘贴或填写材料内容')
      const r = await ingestExpertRawApi(expertId, {
        name: ingName.trim() || undefined,
        content: ingContent,
        llm: useLLM ? llm : undefined,
        useLLM: useLLM && !!llm,
      })
      setIngContent('')
      setIngName('')
      await onReload()
      if (r.notes[0]) onOpenDoc(r.notes[0].path)
      setMessage(
        `证据已存入 ${r.sourcePath}（不可变），生成 ${r.notes.length} 篇协作笔记草稿（待确认评审）。`
      )
    })

  const doHealth = (repair: boolean) =>
    run(repair ? 'repair' : 'health', async () => {
      const r = await healthcheckExpertWikiApi(expertId, repair)
      setHealth(r)
      await onReload()
      setMessage(
        r.ok
          ? `体检通过：无错误（警告 ${r.issues.filter((i) => i.level === 'warn').length} 条，多为待确认笔记提醒）。`
          : `体检发现 ${r.issues.filter((i) => i.level === 'error').length} 个错误（如原始证据哈希被篡改），请查看详情。`
      )
    })

  useEffect(() => {
    if (panel === 'health') {
      setBusy('health')
      setMessage('')
      healthcheckExpertWikiApi(expertId, false)
        .then((r) => {
          setHealth(r)
          return onReload()
        })
        .catch((e) =>
          setMessage('体检失败：' + (e instanceof Error ? e.message : String(e)))
        )
        .finally(() => setBusy(null))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [panel, expertId])

  if (panel === 'ingest') {
    return (
      <div
        className="rounded-xl border p-3 space-y-2"
        style={{ background: 'var(--card-bg)', borderColor: 'var(--border)' }}
      >
        <div className="text-xs font-medium">
          录入原始材料（只写 sources/ 证据 + notes/ 待审草稿，不直写 wiki）
        </div>
        <input
          value={ingName}
          onChange={(e) => setIngName(e.target.value)}
          placeholder="材料文件名（可选，如：叙事技巧.md）"
          className={INPUT}
          style={INPUT_STYLE}
        />
        <textarea
          value={ingContent}
          onChange={(e) => setIngContent(e.target.value)}
          rows={4}
          placeholder="粘贴文章、设定、参考资料正文…"
          className={INPUT + ' resize-y leading-relaxed'}
          style={INPUT_STYLE}
        />
        <div className="flex items-center justify-between">
          <label
            className="text-[11px] flex items-center gap-1.5"
            style={{ color: 'var(--text-tertiary)' }}
          >
            <input
              type="checkbox"
              checked={useLLM}
              onChange={(e) => setUseLLM(e.target.checked)}
            />
            用当前模型 LLM 提炼笔记（需已配置模型）
          </label>
          <button
            className={BTN}
            style={{ background: 'var(--accent)', borderColor: 'var(--accent)', color: '#fff' }}
            onClick={() => void doIngest()}
            disabled={busy !== null}
          >
            {busy === 'ingest' ? '录入中…' : '录入到 sources → notes'}
          </button>
        </div>
      </div>
    )
  }

  if (panel === 'health' && health) {
    return (
      <div
        className="rounded-xl border p-3 space-y-2"
        style={{ background: 'var(--card-bg)', borderColor: 'var(--border)' }}
      >
        <div className="flex items-center justify-between">
          <div className="text-xs font-medium">
            体检报告：{health.ok ? '无错误' : '存在错误'} · 证据 {health.stats.sources} · 笔记{' '}
            {health.stats.notes} · wiki {health.stats.pages} · 待确认 {health.stats.pendingReview}
          </div>
          <div className="flex gap-2">
            <button
              className={BTN_GHOST}
              style={{ background: 'var(--bg-secondary)', color: 'var(--text)' }}
              onClick={() => void doHealth(true)}
              disabled={busy !== null}
            >
              {busy === 'repair' ? '修复中…' : '安全修复目录与索引'}
            </button>
            <button
              className={BTN_GHOST}
              style={{ color: 'var(--text-tertiary)' }}
              onClick={onClose}
            >
              关闭
            </button>
          </div>
        </div>
        {health.issues.length === 0 ? (
          <div className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
            一切干净，无错误也无警告。
          </div>
        ) : (
          <div className="max-h-44 overflow-y-auto space-y-1">
            {health.issues.slice(0, 40).map((i, idx) => (
              <div key={idx} className="text-[11px] flex items-start gap-2">
                <span
                  className="shrink-0 font-mono text-[10px]"
                  style={{ color: i.level === 'error' ? 'var(--accent)' : 'var(--text-tertiary)' }}
                >
                  {i.level === 'error' ? 'ERROR' : 'WARN'} {i.code}
                </span>
                <span style={{ color: 'var(--text-secondary)' }}>{i.detail}</span>
              </div>
            ))}
          </div>
        )}
        <div className="text-[10px]" style={{ color: 'var(--text-tertiary)' }}>
          安全修复只补登新证据、从正文已有引用补齐真实存在的 sources 溯源并重建 index.md / _graph.json / KeyStore，不篡改原件或已登记哈希。
        </div>
      </div>
    )
  }

  return null
}
