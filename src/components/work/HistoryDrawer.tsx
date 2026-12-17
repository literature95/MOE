import { useCallback, useEffect, useState } from 'react'
import {
  fetchWorkHistory,
  fetchWorkHistoryItem,
  restoreWorkHistory,
  type WorkHistoryMeta,
} from '../../api'

interface Props {
  wsPath: string
  filePath: string
  onClose: () => void
  onRestored: (content: string) => void
}

const REASON_LABEL: Record<string, string> = {
  ai: 'AI 覆盖前',
  manual: '手动保存前',
  restore: '恢复前',
}

function fmtSize(n: number): string {
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${n} B`
}

function fmtTime(iso: string): string {
  try {
    return new Date(iso).toLocaleString()
  } catch (_e) {
    return iso
  }
}

/** 历史版本侧栏：列出最近 20 版、预览全文、一键恢复 */
export default function HistoryDrawer({ wsPath, filePath, onClose, onRestored }: Props) {
  const [versions, setVersions] = useState<WorkHistoryMeta[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [previewId, setPreviewId] = useState('')
  const [previewContent, setPreviewContent] = useState('')
  const [previewLoading, setPreviewLoading] = useState(false)
  const [restoringId, setRestoringId] = useState('')

  const loadList = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      setVersions(await fetchWorkHistory(wsPath, filePath))
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setLoading(false)
    }
  }, [wsPath, filePath])

  useEffect(() => {
    void loadList()
    setPreviewId('')
    setPreviewContent('')
    setNotice('')
  }, [loadList])

  const handlePreview = async (id: string) => {
    setPreviewId(id)
    setPreviewLoading(true)
    setNotice('')
    try {
      const item = await fetchWorkHistoryItem(wsPath, filePath, id)
      setPreviewContent(item.content)
    } catch (e: unknown) {
      setPreviewContent(`(读取失败: ${e instanceof Error ? e.message : String(e)})`)
    } finally {
      setPreviewLoading(false)
    }
  }

  const handleRestore = async (id: string) => {
    setRestoringId(id)
    setNotice('')
    try {
      const r = await restoreWorkHistory(wsPath, filePath, id)
      if (!r.ok) {
        setError(r.error || '恢复失败')
        return
      }
      setNotice('已恢复所选版本')
      onRestored(r.content)
      await loadList()
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setRestoringId('')
    }
  }

  return (
    <div className="fixed inset-0 z-40" onClick={onClose}>
      <div
        className="absolute right-0 top-0 bottom-0 border-l flex flex-col shadow-xl"
        style={{
          width: 400,
          maxWidth: '92vw',
          background: 'var(--bg)',
          borderColor: 'var(--border)',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          className="flex items-start justify-between gap-2 px-4 py-3 border-b shrink-0"
          style={{ borderColor: 'var(--border)', background: 'var(--bg-secondary)' }}
        >
          <div className="min-w-0">
            <div className="text-sm font-semibold" style={{ color: 'var(--text)' }}>
              历史版本
            </div>
            <div className="text-xs font-mono truncate" style={{ color: 'var(--text-tertiary)' }}>
              {filePath}
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-1 rounded hover:opacity-60 text-xs shrink-0"
            style={{ color: 'var(--text-tertiary)' }}
          >
            ✕
          </button>
        </div>

        {notice && (
          <div className="px-4 py-1.5 text-xs shrink-0" style={{ color: 'var(--success)' }}>
            {notice}
          </div>
        )}
        {error && (
          <div className="px-4 py-1.5 text-xs shrink-0" style={{ color: 'var(--danger)' }}>
            {error}
          </div>
        )}

        <div className="flex-1 min-h-0 flex flex-col">
          <div className="overflow-y-auto shrink-0" style={{ maxHeight: '45%' }}>
            {loading && (
              <div className="p-4 text-xs" style={{ color: 'var(--text-tertiary)' }}>
                加载中…
              </div>
            )}
            {!loading && versions.length === 0 && (
              <div className="p-4 text-xs" style={{ color: 'var(--text-tertiary)' }}>
                暂无历史版本（每次 AI 覆盖、手动保存或恢复前会自动保存快照，最多保留 20 版）
              </div>
            )}
            {versions.map((v) => (
              <div
                key={v.id}
                className="px-4 py-2 border-b flex items-center justify-between gap-2"
                style={{
                  borderColor: 'var(--border)',
                  background: previewId === v.id ? 'var(--bg-secondary)' : 'transparent',
                }}
              >
                <button
                  onClick={() => handlePreview(v.id)}
                  className="flex-1 min-w-0 text-left"
                  title="点击预览"
                >
                  <div className="text-xs" style={{ color: 'var(--text)' }}>
                    {fmtTime(v.time)}
                  </div>
                  <div className="text-[10px]" style={{ color: 'var(--text-tertiary)' }}>
                    {REASON_LABEL[v.reason] || v.reason} · {fmtSize(v.size)}
                  </div>
                </button>
                <button
                  onClick={() => handleRestore(v.id)}
                  disabled={restoringId === v.id}
                  className="px-2 py-1 rounded text-xs text-white shrink-0"
                  style={{ background: 'var(--accent)' }}
                >
                  {restoringId === v.id ? '恢复中…' : '恢复'}
                </button>
              </div>
            ))}
          </div>

          {previewId && (
            <div className="flex-1 min-h-0 flex flex-col border-t" style={{ borderColor: 'var(--border)' }}>
              <div
                className="px-4 py-1.5 text-xs shrink-0"
                style={{ color: 'var(--text-tertiary)', background: 'var(--bg-secondary)' }}
              >
                版本预览（只读）
              </div>
              <pre
                className="flex-1 overflow-auto p-3 text-xs whitespace-pre-wrap break-words font-mono select-text"
                style={{ color: 'var(--text)', background: 'var(--bg)' }}
              >
                {previewLoading ? '加载中…' : previewContent}
              </pre>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
