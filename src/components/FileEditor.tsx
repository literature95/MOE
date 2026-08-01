import { useState, useEffect, useRef } from 'react'
import { saveFileContent } from '../api'

export default function FileEditor({
  wsPath,
  filePath,
  content,
  onClose,
  onSelect,
  collapsed = false,
  onToggleCollapse,
}: {
  wsPath: string
  filePath: string
  content: string
  onClose: () => void
  onSelect: (text: string, filePath: string) => void
  collapsed?: boolean
  onToggleCollapse?: () => void
}) {
  const [editing, setEditing] = useState(false)
  const [text, setText] = useState(content)
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const textRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    setText(content)
    setEditing(false)
    setSaved(false)
  }, [content, filePath])

  const handleSave = async () => {
    setSaving(true)
    try {
      // saveFileContent 在失败时由 fetchWithRetry 抛出，成功即代表写入完成
      await saveFileContent(wsPath, filePath, text)
      setSaved(true)
      setEditing(false)
      setTimeout(() => setSaved(false), 2000)
    } catch (e) {
      console.error('[FileEditor] save failed:', e)
    } finally {
      setSaving(false)
    }
  }

  const handleSelectText = () => {
    const ta = textRef.current
    if (!ta) return
    const start = ta.selectionStart
    const end = ta.selectionEnd
    if (start !== end) {
      onSelect(text.substring(start, end), filePath)
    }
  }

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 's') {
      e.preventDefault()
      if (editing) handleSave()
    }
  }

  return (
    <div
      className="border-t flex flex-col"
      style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}
    >
      <div
        className="flex items-center justify-between px-3 py-1.5 text-xs border-b"
        style={{ borderColor: 'var(--border)', background: 'var(--bg-secondary)' }}
      >
        <div className="flex items-center gap-2">
          <span className="font-mono" style={{ color: 'var(--text-secondary)' }}>
            {filePath}
          </span>
          {saved && <span style={{ color: 'var(--success)' }}>✓ 已保存</span>}
        </div>
        <div className="flex items-center gap-2">
          {!collapsed && (
            <>
              <button
                onClick={() => setEditing(!editing)}
                className="px-2 py-0.5 rounded text-xs"
                style={{ background: 'var(--card-bg)', color: 'var(--text-secondary)' }}
              >
                {editing ? '取消编辑' : '编辑'}
              </button>
              {editing && (
                <button
                  onClick={handleSave}
                  disabled={saving}
                  className="px-2 py-0.5 rounded text-xs text-white"
                  style={{ background: 'var(--accent)' }}
                >
                  {saving ? '保存中...' : '保存'}
                </button>
              )}
            </>
          )}
          {onToggleCollapse && (
            <button
              onClick={onToggleCollapse}
              className="p-0.5 rounded hover:opacity-60"
              style={{ color: 'var(--text-tertiary)' }}
              title={collapsed ? '展开' : '收起'}
            >
              {collapsed ? '▶' : '▼'}
            </button>
          )}
          <button
            onClick={onClose}
            className="p-0.5 rounded hover:opacity-60"
            style={{ color: 'var(--text-tertiary)' }}
          >
            ✕
          </button>
        </div>
      </div>
      {!collapsed && (
        <div className="flex-1 relative">
          <textarea
            ref={textRef}
            value={editing ? text : content}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={handleKeyDown}
            readOnly={!editing}
            onMouseUp={handleSelectText}
            onKeyUp={handleSelectText}
            className="w-full h-full px-3 py-2 text-xs font-mono leading-relaxed resize-none"
            style={{
              background: editing ? 'var(--card-bg)' : 'var(--bg)',
              color: 'var(--text)',
              border: 'none',
              outline: 'none',
            }}
            spellCheck={false}
          />
          {!editing && (
            <div className="absolute bottom-2 right-2 flex gap-1">
              <button
                onClick={() => {
                  if (textRef.current) {
                    textRef.current.focus()
                    textRef.current.select()
                    document.execCommand('copy')
                  }
                }}
                className="px-2 py-0.5 rounded text-xs"
                style={{ background: 'var(--bg-secondary)', color: 'var(--text-tertiary)' }}
              >
                复制全文
              </button>
              <button
                onClick={() => {
                  if (textRef.current) {
                    const start = textRef.current.selectionStart
                    const end = textRef.current.selectionEnd
                    if (start !== end) {
                      onSelect(text.substring(start, end), filePath)
                    }
                  }
                }}
                className="px-2 py-0.5 rounded text-xs"
                style={{ background: 'var(--accent)', color: '#fff' }}
              >
                选中文本 → AI
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
