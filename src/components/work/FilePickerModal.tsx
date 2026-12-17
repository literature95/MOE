import { useEffect, useState } from 'react'
import { fetchFileTree, fetchSubTree, type TreeNode } from '../../api'

interface Props {
  wsPath: string
  title: string
  onSelect: (relPath: string) => void
  onClose: () => void
}

/** 工作区文件选择弹窗：逐层浏览目录，点击文件选中（相对工作区路径） */
export default function FilePickerModal({ wsPath, title, onSelect, onClose }: Props) {
  const [dir, setDir] = useState('')
  const [entries, setEntries] = useState<TreeNode[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError('')
    const req = dir ? fetchSubTree(wsPath, dir) : fetchFileTree(wsPath)
    req
      .then((nodes) => {
        if (!cancelled) setEntries(nodes || [])
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [wsPath, dir])

  const relOf = (name: string) => (dir ? `${dir}/${name}` : name)
  const goUp = () => {
    if (!dir) return
    const idx = dir.lastIndexOf('/')
    setDir(idx >= 0 ? dir.slice(0, idx) : '')
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center"
      style={{ background: 'rgba(0,0,0,0.45)' }}
      onClick={onClose}
    >
      <div
        className="rounded-xl border shadow-xl flex flex-col overflow-hidden"
        style={{
          width: 520,
          maxWidth: '90vw',
          height: 480,
          maxHeight: '80vh',
          background: 'var(--bg)',
          borderColor: 'var(--border)',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          className="flex items-center justify-between px-4 py-3 border-b shrink-0"
          style={{ borderColor: 'var(--border)', background: 'var(--bg-secondary)' }}
        >
          <div className="min-w-0">
            <div className="text-sm font-semibold" style={{ color: 'var(--text)' }}>
              {title}
            </div>
            <div className="text-xs font-mono truncate" style={{ color: 'var(--text-tertiary)' }}>
              {dir || '（工作区根目录）'}
            </div>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              onClick={goUp}
              disabled={!dir}
              className="px-2.5 py-1 rounded text-xs"
              style={{
                background: 'var(--card-bg)',
                color: dir ? 'var(--text-secondary)' : 'var(--text-tertiary)',
              }}
            >
              上级目录
            </button>
            <button
              onClick={onClose}
              className="p-1 rounded hover:opacity-60 text-xs"
              style={{ color: 'var(--text-tertiary)' }}
            >
              ✕
            </button>
          </div>
        </div>
        <div className="flex-1 overflow-y-auto px-2 py-1">
          {loading && (
            <div className="p-4 text-xs" style={{ color: 'var(--text-tertiary)' }}>
              加载中…
            </div>
          )}
          {!loading && error && (
            <div className="p-4 text-xs" style={{ color: 'var(--danger)' }}>
              {error}
            </div>
          )}
          {!loading && !error && entries.length === 0 && (
            <div className="p-4 text-xs" style={{ color: 'var(--text-tertiary)' }}>
              空目录
            </div>
          )}
          {!loading &&
            !error &&
            entries.map((node) => (
              <button
                key={node.name}
                onClick={() => {
                  if (node.type === 'dir') setDir(relOf(node.name))
                  else onSelect(relOf(node.name))
                }}
                className="w-full flex items-center justify-between gap-2 px-3 py-2 rounded-lg text-left text-sm hover:opacity-80"
                style={{ color: 'var(--text)', background: 'transparent' }}
              >
                <span className="truncate">
                  {node.type === 'dir' ? '📁 ' : '📄 '}
                  {node.name}
                </span>
                {node.type === 'file' && typeof node.size === 'number' && (
                  <span className="text-[10px] shrink-0" style={{ color: 'var(--text-tertiary)' }}>
                    {node.size > 1024 ? `${Math.round(node.size / 1024)} KB` : `${node.size} B`}
                  </span>
                )}
              </button>
            ))}
        </div>
      </div>
    </div>
  )
}
