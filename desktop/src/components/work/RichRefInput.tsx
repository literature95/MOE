import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type CSSProperties,
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react'

const FILE_REF_RE = /@file:([^\s]+)/g
const DRAG_FILE_MIME = 'application/x-moe-work-file'
const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|svg|ico)$/i
const ZERO_WIDTH = '\u200B'
const stripZeroWidth = (s: string): string => s.split(ZERO_WIDTH).join('')

export interface RichRefInputHandle {
  /** 在光标处（未聚焦时追加到末尾）插入若干行引用文本 */
  insertSnippets: (snippets: string[]) => void
  /** 聚焦输入框并把光标放到最后记录的位置 */
  focus: () => void
}

interface Props {
  value: string
  onChange: (value: string) => void
  onInsertImages: (files: File[]) => void
  onInsertRef: (path: string) => void
  /** 批量插入引用（拖入多个文件/文件夹时一次传入，避免连续插入互相覆盖） */
  onInsertRefs?: (paths: string[]) => void
  placeholder?: string
  wsPath?: string
  /** 图片引用 path → data URL，用于悬停预览小图 */
  imagePreviews?: Record<string, string>
  /** 传入时 Enter 触发该回调（如发送消息），Shift+Enter 仍换行 */
  onEnter?: () => void
  /** 外层容器类名（默认填满剩余高度的面板样式） */
  className?: string
  /** 可编辑区类名 */
  editorClassName?: string
  /** 可编辑区样式（合并覆盖默认样式） */
  editorStyle?: CSSProperties
  /** 占位文案类名 */
  placeholderClassName?: string
}

function basenameOf(p: string): string {
  const idx = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'))
  return idx >= 0 ? p.slice(idx + 1) : p
}

function fileUrlOf(wsPath: string, rel: string): string {
  if (!wsPath) return rel
  const base = wsPath.replace(/[\\/]+$/, '')
  const isWin = /^[A-Za-z]:[\\/]/.test(wsPath) || wsPath.includes('\\')
  const cleanRel = rel.replace(/[\\/]+$/, '')
  if (isWin) return `file:///${base}\\${cleanRel.replace(/[\\/]+/g, '\\')}`
  return `file://${base}/${cleanRel.replace(/^[\\/]+/, '')}`
}

/** 取系统拖入 File 的本地绝对路径（Electron preload IPC 优先，兜底旧版 File.path） */
function getLocalFilePath(file: File): string {
  const ea = window.electronAPI
  try {
    if (ea?.getPathForFile) {
      const p = ea.getPathForFile(file)
      if (p) return p
    }
  } catch (_e) {
    /* 忽略，继续兜底 */
  }
  return (file as File & { path?: string }).path || ''
}

/** 本地绝对路径 → 工作区相对路径（posix 分隔符）；不在工作区内返回 null */
function toWorkspaceRel(wsPath: string, absPath: string): string | null {
  if (!wsPath || !absPath) return null
  const ws = wsPath.replace(/\\/g, '/').replace(/\/+$/, '')
  const abs = absPath.replace(/\\/g, '/').replace(/\/+$/, '')
  if (!ws || !abs) return null
  const isWin = /^[A-Za-z]:/.test(ws)
  const cmpWs = isWin ? ws.toLowerCase() : ws
  const cmpAbs = isWin ? abs.toLowerCase() : abs
  if (cmpAbs === cmpWs || !cmpAbs.startsWith(cmpWs + '/')) return null
  return abs.slice(ws.length + 1).replace(/^\/+/, '')
}

function createChip(path: string, wsPath: string): HTMLElement {
  const chip = document.createElement('span')
  chip.setAttribute('contenteditable', 'false')
  chip.setAttribute('data-path', path)
  // 图片引用改用自定义悬停小图预览，不再弹出纯路径提示
  if (!IMAGE_EXT_RE.test(path)) chip.title = fileUrlOf(wsPath, path)
  chip.style.cssText =
    'display:inline-flex;align-items:center;gap:4px;padding:1px 8px 1px 3px;margin:0 2px;border-radius:9999px;' +
    'background:var(--bg-secondary,#eef0f3);color:var(--accent,#2563eb);font-family:inherit;font-size:inherit;' +
    'line-height:1.5;vertical-align:baseline;user-select:none;white-space:nowrap;max-width:240px;'
  const btn = document.createElement('button')
  btn.type = 'button'
  btn.setAttribute('data-chip-remove', '1')
  btn.title = '移除引用'
  btn.textContent = '×'
  btn.style.cssText =
    'display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;padding:0;border:none;' +
    'border-radius:9999px;background:#374151;color:#fff;font-size:10px;line-height:14px;cursor:pointer;flex-shrink:0;'
  const label = document.createElement('span')
  label.textContent = basenameOf(path)
  label.style.cssText = 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;'
  chip.appendChild(btn)
  chip.appendChild(label)
  return chip
}

function renderValue(el: HTMLElement, value: string, wsPath: string): void {
  el.textContent = ''
  const frag = document.createDocumentFragment()
  const re = new RegExp(FILE_REF_RE.source, 'g')
  let last = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(value)) !== null) {
    if (m.index > last) frag.appendChild(document.createTextNode(value.slice(last, m.index)))
    // 胶囊两侧加零宽文本锚点：不可编辑节点在行首/行尾时仍能把光标放到其前后输入文字
    frag.appendChild(document.createTextNode(ZERO_WIDTH))
    frag.appendChild(createChip(m[1], wsPath))
    frag.appendChild(document.createTextNode(ZERO_WIDTH))
    last = m.index + m[0].length
  }
  if (last < value.length) frag.appendChild(document.createTextNode(value.slice(last)))
  el.appendChild(frag)
}

function serializeNode(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return stripZeroWidth(node.nodeValue || '')
  if (node.nodeType !== Node.ELEMENT_NODE) return ''
  const el = node as HTMLElement
  const path = el.getAttribute('data-path')
  if (path) return `@file:${path}`
  if (el.tagName === 'BR') return '\n'
  let out = ''
  for (const child of Array.from(node.childNodes)) out += serializeNode(child)
  if ((el.tagName === 'DIV' || el.tagName === 'P') && node.nextSibling) out += '\n'
  return out
}

function serialize(el: HTMLElement): string {
  let out = ''
  for (const child of Array.from(el.childNodes)) out += serializeNode(child)
  return out
}

function serializeRangeContents(frag: DocumentFragment): string {
  let out = ''
  for (const child of Array.from(frag.childNodes)) out += serializeNode(child)
  return out
}

function getCaretOffset(el: HTMLElement): number | null {
  const sel = window.getSelection()
  if (!sel || sel.rangeCount === 0) return null
  const range = sel.getRangeAt(0)
  if (!el.contains(range.startContainer)) return null
  const pre = range.cloneRange()
  pre.selectNodeContents(el)
  pre.setEnd(range.endContainer, range.endOffset)
  return serializeRangeContents(pre.cloneContents()).length
}

function placeCaret(el: HTMLElement, offset: number): void {
  const sel = window.getSelection()
  if (!sel) return
  let remaining = Math.max(0, offset)
  let done = false
  const setStart = (node: Node, off: number) => {
    const r = document.createRange()
    r.setStart(node, off)
    r.collapse(true)
    sel.removeAllRanges()
    sel.addRange(r)
    done = true
  }
  const setBefore = (node: Node) => {
    const r = document.createRange()
    r.setStartBefore(node)
    r.collapse(true)
    sel.removeAllRanges()
    sel.addRange(r)
    done = true
  }
  const setAfter = (node: Node) => {
    const r = document.createRange()
    r.setStartAfter(node)
    r.collapse(true)
    sel.removeAllRanges()
    sel.addRange(r)
    done = true
  }
  const visit = (node: Node) => {
    if (done) return
    if (node.nodeType === Node.TEXT_NODE) {
      const raw = node.nodeValue || ''
      let strippedLen = 0
      for (let i = 0; i < raw.length; i++) {
        if (raw[i] !== ZERO_WIDTH) strippedLen++
      }
      if (remaining <= strippedLen) {
        let idx = 0
        let count = 0
        while (idx < raw.length && count < remaining) {
          if (raw[idx] !== ZERO_WIDTH) count++
          idx++
        }
        setStart(node, idx)
        return
      }
      remaining -= strippedLen
      return
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return
    const childAsEl = node as HTMLElement
    const path = childAsEl.getAttribute('data-path')
    if (path) {
      const len = `@file:${path}`.length
      if (remaining <= 0) {
        setBefore(childAsEl)
        return
      }
      remaining -= len
      if (remaining <= 0) {
        setAfter(childAsEl)
        return
      }
      return
    }
    if (childAsEl.tagName === 'BR') {
      if (remaining <= 1) {
        setAfter(childAsEl)
        return
      }
      remaining -= 1
      return
    }
    for (const child of Array.from(childAsEl.childNodes)) {
      visit(child)
      if (done) return
    }
  }
  for (const child of Array.from(el.childNodes)) {
    visit(child)
    if (done) return
  }
  if (!done) {
    const r = document.createRange()
    r.selectNodeContents(el)
    r.collapse(false)
    sel.removeAllRanges()
    sel.addRange(r)
  }
}

/** 支持 @file: 引用以胶囊形式内联显示的内容可编辑输入框（底层值仍为纯文本 @file:路径） */
export const RichRefInput = forwardRef<RichRefInputHandle, Props>(function RichRefInput(
  {
    value,
    onChange,
    onInsertImages,
    onInsertRef,
    onInsertRefs,
    placeholder,
    wsPath = '',
    imagePreviews,
    onEnter,
    className,
    editorClassName,
    editorStyle,
    placeholderClassName,
  },
  ref
) {
  const editorRef = useRef<HTMLDivElement | null>(null)
  const valueRef = useRef(value)
  const onChangeRef = useRef(onChange)
  const onEnterRef = useRef(onEnter)
  const pendingCaretRef = useRef<number | null>(null)
  const lastCaretRef = useRef<number | null>(null)
  const [preview, setPreview] = useState<{ path: string; left: number; top: number } | null>(
    null
  )
  valueRef.current = value
  onChangeRef.current = onChange
  onEnterRef.current = onEnter

  // 持续记录输入框内最后一次光标位置（焦点移出到资源管理器后仍可用该位置插入引用）
  useEffect(() => {
    const onSelectionChange = () => {
      const el = editorRef.current
      if (!el) return
      const off = getCaretOffset(el)
      if (off != null) lastCaretRef.current = off
    }
    document.addEventListener('selectionchange', onSelectionChange)
    return () => document.removeEventListener('selectionchange', onSelectionChange)
  }, [])

  useImperativeHandle(
    ref,
    () => ({
      insertSnippets: (snippets: string[]) => {
        if (!snippets.length) return
        const el = editorRef.current
        const content = valueRef.current
        const focused = !!el && document.activeElement === el
        const selectionOffset = focused && el ? getCaretOffset(el) : null
        const savedOffset = selectionOffset ?? lastCaretRef.current ?? content.length
        const caret = Math.max(0, Math.min(savedOffset, content.length))
        const before = content.slice(0, caret)
        const after = content.slice(caret)
        const allRefs = snippets.every((s) => /^@file:[^\s]+$/.test(s))
        let lead = ''
        let block = ''
        let trail = ''
        if (allRefs) {
          // 文件/图片引用保持与前后文本同一行，仅在需要时自动补一个空格
          block = snippets.join(' ')
          lead = before && !/\s$/.test(before) ? ' ' : ''
          trail = after && !/^\s/.test(after) ? ' ' : ''
        } else {
          lead = before && !before.endsWith('\n') ? '\n' : ''
          block = snippets.join('\n')
          trail = after && !after.startsWith('\n') ? '\n' : ''
        }
        const next = `${before}${lead}${block}${trail}${after}`
        pendingCaretRef.current = (before + lead + block).length
        lastCaretRef.current = pendingCaretRef.current
        onChangeRef.current(next)
      },
      focus: () => {
        const el = editorRef.current
        if (!el) return
        el.focus()
        const sel = window.getSelection()
        const inside =
          !!sel && sel.rangeCount > 0 && !!sel.anchorNode && el.contains(sel.anchorNode)
        if (!inside) {
          const content = valueRef.current
          const saved = lastCaretRef.current ?? content.length
          const pos = Math.max(0, Math.min(saved, content.length))
          lastCaretRef.current = pos
          placeCaret(el, pos)
        }
      },
    }),
    []
  )

  // 外部值变化（加载输入文档、插入引用、切换标签）时重建 DOM；光标待定则恢复焦点与位置
  useLayoutEffect(() => {
    const el = editorRef.current
    if (!el) return
    const domText = serialize(el)
    let changed = false
    if (domText !== value) {
      renderValue(el, value, wsPath)
      changed = true
      setPreview(null)
    }
    if (pendingCaretRef.current != null) {
      const pos = pendingCaretRef.current
      pendingCaretRef.current = null
      lastCaretRef.current = pos
      el.focus()
      placeCaret(el, pos)
      return
    }
    if (changed) {
      lastCaretRef.current = value.length
      if (document.activeElement === el) placeCaret(el, value.length)
    }
  }, [value, wsPath])

  const emitChange = () => {
    const el = editorRef.current
    if (!el) return
    onChangeRef.current(serialize(el))
  }

  const insertPlainText = (text: string) => {
    const el = editorRef.current
    if (!el) return
    const plain = stripZeroWidth(text)
    const sel = window.getSelection()
    const inside = !!sel && !!sel.anchorNode && el.contains(sel.anchorNode)
    if (!sel || !inside || sel.rangeCount === 0) {
      const next = valueRef.current + plain
      pendingCaretRef.current = next.length
      onChangeRef.current(next)
      return
    }
    const range = sel.getRangeAt(0)
    range.deleteContents()
    const node = document.createTextNode(plain)
    range.insertNode(node)
    const r = document.createRange()
    r.setStartAfter(node)
    r.collapse(true)
    sel.removeAllRanges()
    sel.addRange(r)
    emitChange()
  }

  const handleInput = () => {
    emitChange()
  }

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
      e.preventDefault()
      if (onEnterRef.current && !e.shiftKey) {
        onEnterRef.current()
        return
      }
      insertPlainText('\n')
    }
  }

  const handlePaste = (e: ClipboardEvent<HTMLDivElement>) => {
    const files = Array.from(e.clipboardData?.files || []).filter((f) =>
      f.type.startsWith('image/')
    )
    if (files.length) {
      e.preventDefault()
      onInsertImages(files)
      return
    }
    const text = e.clipboardData?.getData('text/plain') || ''
    if (text) {
      e.preventDefault()
      insertPlainText(text)
    }
  }

  const handleCopy = (e: ClipboardEvent<HTMLDivElement>) => {
    const el = editorRef.current
    const sel = window.getSelection()
    if (!el || !sel || sel.rangeCount === 0) return
    const range = sel.getRangeAt(0)
    if (!el.contains(range.commonAncestorContainer)) return
    e.preventDefault()
    e.clipboardData?.setData('text/plain', serializeRangeContents(range.cloneContents()))
  }

  const insertRefs = (paths: string[]) => {
    const uniq = Array.from(new Set(paths.filter(Boolean)))
    if (!uniq.length) return
    if (onInsertRefs) {
      onInsertRefs(uniq)
      return
    }
    for (const p of uniq) onInsertRef(p)
  }

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    const allFiles = Array.from(e.dataTransfer?.files || [])
    const images = allFiles.filter((f) => f.type.startsWith('image/'))
    if (images.length) {
      e.preventDefault()
      onInsertImages(images)
      return
    }
    if (allFiles.length) {
      e.preventDefault()
      if (!wsPath) {
        alert('请先选择工作区后再拖入文件或文件夹')
        return
      }
      const refs: string[] = []
      let outside = 0
      for (const f of allFiles) {
        const rel = toWorkspaceRel(wsPath, getLocalFilePath(f))
        if (rel) refs.push(rel)
        else outside++
      }
      if (refs.length) insertRefs(refs)
      if (refs.length === 0 && outside > 0) {
        alert('只能拖入当前工作区内的文件或文件夹')
      }
      return
    }
    const refPath = e.dataTransfer?.getData(DRAG_FILE_MIME) || ''
    if (refPath) {
      e.preventDefault()
      insertRefs([refPath])
      return
    }
    const plain = e.dataTransfer?.getData('text/plain') || ''
    if (plain) {
      e.preventDefault()
      insertPlainText(plain)
    }
  }

  const handleDragOver = (e: DragEvent<HTMLDivElement>) => {
    const types = Array.from(e.dataTransfer?.types || [])
    if (types.includes('Files') || types.includes(DRAG_FILE_MIME)) {
      e.preventDefault()
      e.dataTransfer.dropEffect = 'copy'
    }
  }

  const handleClick = (e: ReactMouseEvent<HTMLDivElement>) => {
    const el = editorRef.current
    if (!el) return
    const target = e.target as HTMLElement
    const btn = target.closest('[data-chip-remove]') as HTMLElement | null
    if (!btn) return
    e.preventDefault()
    e.stopPropagation()
    const chip = btn.closest('[data-path]')
    if (!chip || !chip.parentNode) return
    const parent = chip.parentNode
    const nextSibling = chip.nextSibling
    parent.removeChild(chip)
    setPreview(null)
    // 聚焦输入框并把光标放到原位置（被删引用处），避免焦点留在已删除按钮上
    el.focus()
    const sel = window.getSelection()
    if (sel) {
      const r = document.createRange()
      if (nextSibling) {
        r.setStart(parent, Array.from(parent.childNodes).indexOf(nextSibling as ChildNode))
      } else {
        r.selectNodeContents(parent)
        r.collapse(false)
      }
      r.collapse(true)
      sel.removeAllRanges()
      sel.addRange(r)
    }
    emitChange()
  }

  const handleMouseOver = (e: ReactMouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement
    const chip = target.closest('[data-path]') as HTMLElement | null
    if (!chip) {
      setPreview((prev) => (prev ? null : prev))
      return
    }
    const path = chip.getAttribute('data-path') || ''
    if (!path || !IMAGE_EXT_RE.test(path)) {
      setPreview((prev) => (prev ? null : prev))
      return
    }
    const rect = chip.getBoundingClientRect()
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - 200))
    const top = rect.top
    setPreview((prev) =>
      prev && prev.path === path && prev.left === left && prev.top === top
        ? prev
        : { path, left, top }
    )
  }

  return (
    <div className={className ?? 'relative flex-1 min-h-0 min-w-0'}>
      {!value && (
        <div
          className={
            placeholderClassName ??
            'absolute left-3 top-3 right-3 text-sm font-mono pointer-events-none'
          }
          style={{ color: 'var(--text-tertiary)' }}
        >
          {placeholder}
        </div>
      )}
      <div
        ref={editorRef}
        contentEditable
        suppressContentEditableWarning
        spellCheck={false}
        onInput={handleInput}
        onKeyDown={handleKeyDown}
        onPaste={handlePaste}
        onDrop={handleDrop}
        onDragOver={handleDragOver}
        onClick={handleClick}
        onCopy={handleCopy}
        onMouseOver={handleMouseOver}
        onMouseLeave={() => setPreview(null)}
        className={
          editorClassName ??
          'w-full h-full p-3 text-sm font-mono outline-none select-text overflow-y-auto'
        }
        style={{
          background: 'var(--bg)',
          color: 'var(--text)',
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-word',
          ...editorStyle,
        }}
      />
      {preview && (
        <div
          className="fixed z-[130] pointer-events-none"
          style={{ left: preview.left, top: preview.top - 8, transform: 'translateY(-100%)' }}
        >
          <div
            className="rounded-lg border shadow-xl p-1.5"
            style={{ background: 'var(--card-bg)', borderColor: 'var(--border)' }}
          >
            {imagePreviews?.[preview.path] ? (
              <img
                src={imagePreviews[preview.path]}
                alt={basenameOf(preview.path)}
                style={{
                  display: 'block',
                  maxWidth: 180,
                  maxHeight: 120,
                  borderRadius: 4,
                }}
              />
            ) : (
              <div
                className="flex items-center justify-center text-[11px]"
                style={{ width: 120, height: 60, color: 'var(--text-tertiary)' }}
              >
                图片加载中…
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
})

export default RichRefInput
