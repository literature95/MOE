import { useState, useEffect, useRef } from 'react'
import { saveFileContent } from '../api'

export default function FileEditor({
  wsPath,
  filePath,
  content,
  onClose,
  onSelect,
}: {
  wsPath: string
  filePath: string
  content: string
  onClose: () => void
  onSelect: (text: string, filePath: string) => void
}) {
  const [editing, setEditing] = useState(false)
  const [text, setText] = useState(content)
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const textRef = useRef<HTMLTextAreaElement>(null)
  // pre 展示模式下缓存用户选中的文字(点击按钮时 selection 已丢失)
  const preSelectionRef = useRef('')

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

  // pre 模式:鼠标抬起/键盘松开时缓存当前选区
  const handlePreSelectionChange = () => {
    const sel = window.getSelection()
    preSelectionRef.current = sel ? sel.toString() : ''
  }

  // pre 模式:点击「选中文本 → AI」时读取缓存的选区
  const handleSelectFromPre = () => {
    if (preSelectionRef.current) {
      onSelect(preSelectionRef.current, filePath)
    }
  }

  // 复制全文:优先用 Clipboard API,降级到 execCommand
  const handleCopyAll = async () => {
    try {
      await navigator.clipboard.writeText(content)
    } catch (_e) {
      // 降级:临时 textarea + execCommand
      const tmp = document.createElement('textarea')
      tmp.value = content
      tmp.style.position = 'fixed'
      tmp.style.opacity = '0'
      document.body.appendChild(tmp)
      tmp.select()
      document.execCommand('copy')
      document.body.removeChild(tmp)
    }
  }

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 's') {
      e.preventDefault()
      if (editing) handleSave()
    }
  }

  return (
    <aside
      className="flex flex-col h-full"
      style={{ background: 'var(--bg)' }}
    >
      {/* 页面式标题栏:文件路径作为页面标题 */}
      <header
        className="px-4 py-3 border-b shrink-0"
        style={{ borderColor: 'var(--border)', background: 'var(--bg)' }}
      >
        <div className="flex items-start justify-between gap-2">
          <div className="flex flex-col gap-0.5 overflow-hidden">
            <span
              className="text-sm font-semibold truncate"
              style={{ color: 'var(--text)' }}
            >
              {filePath.split('/').pop()}
            </span>
            <span
              className="text-xs font-mono truncate"
              style={{ color: 'var(--text-tertiary)' }}
            >
              {filePath}
            </span>
            {saved && <span className="text-xs" style={{ color: 'var(--success)' }}>✓ 已保存</span>}
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            {!editing ? (
              <button
                onClick={() => setEditing(true)}
                className="px-2.5 py-1 rounded text-xs transition-colors"
                style={{ background: 'var(--card-bg)', color: 'var(--text-secondary)' }}
              >
                编辑
              </button>
            ) : (
              <>
                <button
                  onClick={() => setEditing(false)}
                  className="px-2.5 py-1 rounded text-xs transition-colors"
                  style={{ background: 'var(--card-bg)', color: 'var(--text-secondary)' }}
                >
                  取消
                </button>
                <button
                  onClick={handleSave}
                  disabled={saving}
                  className="px-2.5 py-1 rounded text-xs text-white transition-colors"
                  style={{ background: 'var(--accent)' }}
                >
                  {saving ? '保存中...' : '保存'}
                </button>
              </>
            )}
            <button
              onClick={onClose}
              className="p-1 rounded transition-colors hover:opacity-60"
              style={{ color: 'var(--text-tertiary)' }}
              title="关闭"
            >
              ✕
            </button>
          </div>
        </div>
      </header>

      {/* 内容区:编辑时左右分栏(原始 | 编辑),非编辑时单栏展示 */}
      {editing ? (
        <div className="flex-1 flex overflow-hidden">
          {/* 左:原始内容只读 */}
          <div
            className="flex-1 overflow-auto border-r"
            style={{ borderColor: 'var(--border)' }}
          >
            <pre
              className="w-full px-3 py-3 text-xs font-mono leading-relaxed whitespace-pre-wrap break-words"
              style={{ background: 'var(--bg)', color: 'var(--text-secondary)' }}
            >
              {content}
            </pre>
          </div>
          {/* 右:编辑区 */}
          <div className="flex-1 overflow-auto">
            <textarea
              ref={textRef}
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={handleKeyDown}
              className="w-full h-full px-3 py-3 text-xs font-mono leading-relaxed resize-none"
              style={{
                background: 'var(--card-bg)',
                color: 'var(--text)',
                border: 'none',
                outline: 'none',
              }}
              spellCheck={false}
            />
          </div>
        </div>
      ) : (
        <div className="flex-1 overflow-auto">
          <pre
            className="w-full px-4 py-3 text-xs font-mono leading-relaxed whitespace-pre-wrap break-words"
            style={{ background: 'var(--bg)', color: 'var(--text)' }}
            onMouseUp={handlePreSelectionChange}
            onKeyUp={handlePreSelectionChange}
          >
            {content}
          </pre>
        </div>
      )}

      {/* 底部工具栏:复制全文 / 选中文本 → AI */}
      {!editing && (
        <footer
          className="flex justify-end items-center gap-1.5 px-4 py-2 border-t shrink-0"
          style={{ borderColor: 'var(--border)', background: 'var(--bg-secondary)' }}
        >
          <button
            onClick={handleCopyAll}
            className="px-2.5 py-1 rounded text-xs transition-colors"
            style={{ background: 'var(--card-bg)', color: 'var(--text-tertiary)' }}
          >
            复制全文
          </button>
          <button
            onClick={handleSelectFromPre}
            className="px-2.5 py-1 rounded text-xs text-white transition-colors"
            style={{ background: 'var(--accent)' }}
          >
            选中文本 → AI
          </button>
        </footer>
      )}
    </aside>
  )
}
