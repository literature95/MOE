import { useCallback, useEffect, useRef, useState } from 'react'
import {
  ChevronDown,
  ChevronRight,
  File,
  FileArchive,
  FileCode,
  FileImage,
  FileJson,
  FileText,
  Globe,
  Hash,
  Settings,
  RotateCw,
  type LucideIcon,
} from 'lucide-react'
import { fetchSubTree, renameWorkspaceEntry, deleteWorkspaceEntry } from '../api'

interface IconSpec {
  Icon: LucideIcon
  color: string
}

const EXT_ICONS: Record<string, IconSpec> = {
  ts: { Icon: FileCode, color: '#3178c6' },
  tsx: { Icon: FileCode, color: '#3178c6' },
  mts: { Icon: FileCode, color: '#3178c6' },
  cts: { Icon: FileCode, color: '#3178c6' },
  js: { Icon: FileCode, color: '#e8bf6a' },
  jsx: { Icon: FileCode, color: '#e8bf6a' },
  mjs: { Icon: FileCode, color: '#e8bf6a' },
  cjs: { Icon: FileCode, color: '#e8bf6a' },
  json: { Icon: FileJson, color: '#e8bf6a' },
  md: { Icon: FileText, color: '#519aba' },
  mdx: { Icon: FileText, color: '#519aba' },
  css: { Icon: Hash, color: '#42a5f5' },
  scss: { Icon: Hash, color: '#cf649a' },
  less: { Icon: Hash, color: '#42a5f5' },
  html: { Icon: Globe, color: '#e44d26' },
  htm: { Icon: Globe, color: '#e44d26' },
  py: { Icon: FileCode, color: '#3572a5' },
  yaml: { Icon: Settings, color: '#a074c4' },
  yml: { Icon: Settings, color: '#a074c4' },
  toml: { Icon: Settings, color: '#9c4221' },
  ini: { Icon: Settings, color: '#a074c4' },
  sh: { Icon: FileCode, color: '#89e051' },
  bat: { Icon: FileCode, color: '#89e051' },
  ps1: { Icon: FileCode, color: '#3178c6' },
  txt: { Icon: FileText, color: '#9aa0a6' },
  log: { Icon: FileText, color: '#9aa0a6' },
  png: { Icon: FileImage, color: '#a074c4' },
  jpg: { Icon: FileImage, color: '#a074c4' },
  jpeg: { Icon: FileImage, color: '#a074c4' },
  gif: { Icon: FileImage, color: '#a074c4' },
  webp: { Icon: FileImage, color: '#a074c4' },
  svg: { Icon: FileImage, color: '#ffb13b' },
  ico: { Icon: FileImage, color: '#a074c4' },
  zip: { Icon: FileArchive, color: '#e8bf6a' },
  tar: { Icon: FileArchive, color: '#e8bf6a' },
  gz: { Icon: FileArchive, color: '#e8bf6a' },
  '7z': { Icon: FileArchive, color: '#e8bf6a' },
}

const SPECIAL_FILE_ICONS: Record<string, IconSpec> = {
  '.gitignore': { Icon: Settings, color: '#f14e32' },
  '.gitattributes': { Icon: Settings, color: '#f14e32' },
  '.npmrc': { Icon: Settings, color: '#cb3837' },
  '.prettierignore': { Icon: Settings, color: '#c596c7' },
  '.prettierrc': { Icon: FileJson, color: '#c596c7' },
  '.prettierrc.json': { Icon: FileJson, color: '#c596c7' },
  '.prettierrc.js': { Icon: FileCode, color: '#e8bf6a' },
  '.eslintrc': { Icon: FileJson, color: '#4b32c3' },
  '.eslintrc.json': { Icon: FileJson, color: '#4b32c3' },
  'package.json': { Icon: FileJson, color: '#f0db4f' },
  'package-lock.json': { Icon: FileJson, color: '#f0db4f' },
  'tsconfig.json': { Icon: Settings, color: '#3178c6' },
  'vite.config.ts': { Icon: Settings, color: '#bd34fe' },
  'tailwind.config.js': { Icon: Settings, color: '#38bdf8' },
  'postcss.config.js': { Icon: Settings, color: '#dd3a0a' },
  'readme.md': { Icon: FileText, color: '#519aba' },
}

function getFileIconSpec(name: string): IconSpec {
  const lower = name.toLowerCase()
  if (SPECIAL_FILE_ICONS[lower]) return SPECIAL_FILE_ICONS[lower]
  const ext = lower.match(/\.([^.]+)$/)?.[1]
  if (ext && EXT_ICONS[ext]) return EXT_ICONS[ext]
  return { Icon: File, color: '#9aa0a6' }
}

interface TreeNode {
  name: string
  type: 'file' | 'dir'
  size?: number
  children?: TreeNode[]
  hasChildren?: boolean
}

function joinPath(prefix: string, name: string): string {
  return prefix ? `${prefix}/${name}` : name
}

function hasSelectedChild(path: string, selected: Set<string>): boolean {
  const prefix = `${path}/`
  for (const p of selected) {
    if (p.startsWith(prefix)) return true
  }
  return false
}

function rootNameOf(wsPath: string): string {
  const cleaned = wsPath.replace(/[\\/]+$/, '')
  if (!cleaned) return '工作区'
  return cleaned.split(/[\\/]/).pop() || cleaned
}

/** 拼接工作区相对路径对应的绝对路径（保持工作区原本的分隔符风格） */
function absPathOf(wsPath: string, rel: string): string {
  const isWin = /^[A-Za-z]:[\\/]/.test(wsPath) || wsPath.includes('\\')
  const sep = isWin ? '\\' : '/'
  const base = wsPath.replace(/[\\/]+$/, '')
  return `${base}${sep}${rel.replace(/[\\/]+/g, sep)}`
}

function fallbackCopyText(text: string): void {
  const tmp = document.createElement('textarea')
  tmp.value = text
  tmp.style.position = 'fixed'
  tmp.style.opacity = '0'
  document.body.appendChild(tmp)
  tmp.select()
  document.execCommand('copy')
  document.body.removeChild(tmp)
}

function copyText(text: string): void {
  if (navigator.clipboard?.writeText) {
    void navigator.clipboard.writeText(text).catch(() => fallbackCopyText(text))
  } else {
    fallbackCopyText(text)
  }
}

function MenuSep() {
  return <div className="my-1" style={{ borderTop: '1px solid var(--border)' }} />
}

function MenuItem({
  label,
  onClick,
  danger = false,
}: {
  label: string
  onClick: () => void
  danger?: boolean
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="w-full px-3 py-1.5 text-left hover:bg-[var(--card-bg)] flex items-center justify-between gap-4"
      style={{ color: danger ? 'var(--danger)' : 'var(--text)' }}
    >
      <span>{label}</span>
    </button>
  )
}

export default function FileTree({
  tree,
  selected,
  onSelect,
  onToggleSelect,
  wsPath = '',
  loading = false,
  collapseKey = 0,
  refreshKey = 0,
  onInsertRef,
  insertRefLabel,
  onOpenHistory,
  onFileRenamed,
  onFileDeleted,
  onTreeChanged,
}: {
  tree: TreeNode[]
  selected: Set<string>
  onSelect: (path: string) => void
  onToggleSelect: (path: string) => void
  wsPath?: string
  loading?: boolean
  collapseKey?: number
  /** 外部刷新信号（AI 运行结束等）：变化时重新拉取已展开的懒加载子目录 */
  refreshKey?: number
  onInsertRef?: (path: string) => void
  insertRefLabel?: string
  onOpenHistory?: (path: string) => void
  onFileRenamed?: (oldRel: string, newRel: string) => void
  onFileDeleted?: (rel: string) => void
  onTreeChanged?: () => void
}) {
  const [rootOpen, setRootOpen] = useState(true)
  const lastCollapseKey = useRef(collapseKey)
  // 本地刷新信号：删除/重命名成功后递增，驱动已展开的懒加载子目录重新拉取
  const [localRefresh, setLocalRefresh] = useState(0)
  const refreshToken = refreshKey + localRefresh
  const [menu, setMenu] = useState<{
    path: string
    kind: 'file' | 'dir'
    x: number
    y: number
  } | null>(null)
  const [dialog, setDialog] = useState<{
    kind: 'rename' | 'delete'
    path: string
    name: string
    isDir: boolean
  } | null>(null)
  const [renameValue, setRenameValue] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    setRootOpen(true)
  }, [wsPath])

  useEffect(() => {
    if (collapseKey !== lastCollapseKey.current) {
      lastCollapseKey.current = collapseKey
      setRootOpen(false)
    }
  }, [collapseKey])

  useEffect(() => {
    if (!menu) return
    const close = () => setMenu(null)
    document.addEventListener('mousedown', close)
    return () => document.removeEventListener('mousedown', close)
  }, [menu])

  useEffect(() => {
    if (!menu && !dialog) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMenu(null)
        setDialog(null)
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [menu, dialog])

  useEffect(() => {
    return () => {
      if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current)
    }
  }, [])

  const showNotice = (msg: string) => {
    setNotice(msg)
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current)
    noticeTimerRef.current = setTimeout(() => {
      noticeTimerRef.current = null
      setNotice('')
    }, 2600)
  }

  const openContext = (path: string, kind: 'file' | 'dir', x: number, y: number) => {
    setMenu({ path, kind, x, y })
  }

  const startRename = () => {
    if (!menu) return
    const name = menu.path.split('/').pop() || menu.path
    setRenameValue(name)
    setDialog({ kind: 'rename', path: menu.path, name, isDir: menu.kind === 'dir' })
    setMenu(null)
  }

  const startDelete = () => {
    if (!menu) return
    const name = menu.path.split('/').pop() || menu.path
    setDialog({ kind: 'delete', path: menu.path, name, isDir: menu.kind === 'dir' })
    setMenu(null)
  }

  const submitRename = async () => {
    if (!dialog || dialog.kind !== 'rename' || busy || !wsPath) return
    const newName = renameValue.trim()
    if (!newName) {
      showNotice('名称不能为空')
      return
    }
    if (/[\\/]/.test(newName) || newName === '.' || newName === '..') {
      showNotice('名称不能包含路径分隔符')
      return
    }
    if (newName === dialog.name) {
      setDialog(null)
      return
    }
    setBusy(true)
    try {
      const r = await renameWorkspaceEntry(wsPath, dialog.path, newName)
      if (!r.ok) {
        showNotice(r.error || '重命名失败')
        return
      }
      const oldRel = dialog.path
      setDialog(null)
      onFileRenamed?.(oldRel, r.path)
      setLocalRefresh((n) => n + 1)
      onTreeChanged?.()
      showNotice('已重命名')
    } catch (e) {
      showNotice(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const submitDelete = async () => {
    if (!dialog || dialog.kind !== 'delete' || busy || !wsPath) return
    setBusy(true)
    try {
      const r = await deleteWorkspaceEntry(wsPath, dialog.path)
      if (!r.ok) {
        showNotice(r.error || '删除失败')
        return
      }
      const rel = dialog.path
      setDialog(null)
      onFileDeleted?.(rel)
      setLocalRefresh((n) => n + 1)
      onTreeChanged?.()
      showNotice('已删除')
    } catch (e) {
      showNotice(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const rootName = rootNameOf(wsPath)
  const rootHasSelected = selected.size > 0
  const shellApi = typeof window !== 'undefined' ? window.electronAPI : undefined
  const menuPath = menu?.path || ''
  const menuLeft = menu ? Math.max(8, Math.min(menu.x, window.innerWidth - 220)) : 0
  const menuTop = menu ? Math.max(8, Math.min(menu.y, window.innerHeight - 380)) : 0

  return (
    <div className="text-[13px] select-none">
      {/* 工作区根节点（默认展开，点击折叠/展开） */}
      <div
        className="flex items-center h-7 rounded cursor-pointer pr-1"
        style={{ color: 'var(--text)' }}
        onClick={() => setRootOpen((v) => !v)}
        title={wsPath || rootName}
      >
        <span className="w-5 h-full flex items-center justify-center shrink-0">
          {rootOpen ? (
            <ChevronDown size={14} style={{ color: 'var(--text-tertiary)' }} />
          ) : (
            <ChevronRight size={14} style={{ color: 'var(--text-tertiary)' }} />
          )}
        </span>
        <span className="truncate flex-1 font-semibold">{rootName}</span>
        {rootHasSelected && (
          <span
            className="ml-auto mr-1 w-1.5 h-1.5 rounded-full shrink-0"
            style={{ background: 'var(--accent)' }}
          />
        )}
      </div>

      {rootOpen && (
        <div>
          {loading && tree.length === 0 ? (
            <div
              className="flex items-center gap-1.5 pl-6 py-1 text-[11px]"
              style={{ color: 'var(--text-tertiary)' }}
            >
              <RotateCw size={12} className="animate-spin" />
              加载中…
            </div>
          ) : tree.length === 0 ? (
            <div className="pl-6 py-1 text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
              空文件夹
            </div>
          ) : (
            tree.map((node) => (
              <TreeNodeRow
                key={node.name}
                node={node}
                prefix=""
                depth={1}
                selected={selected}
                onSelect={onSelect}
                onToggleSelect={onToggleSelect}
                onContextMenu={openContext}
                wsPath={wsPath}
                refreshToken={refreshToken}
              />
            ))
          )}
        </div>
      )}

      {menu && (
        <div
          className="fixed z-[110] min-w-[200px] py-1 rounded-lg border shadow-xl text-xs"
          style={{
            left: menuLeft,
            top: menuTop,
            background: 'var(--bg)',
            borderColor: 'var(--border)',
            color: 'var(--text)',
            maxHeight: 'calc(100vh - 16px)',
            overflowY: 'auto',
          }}
          onMouseDown={(e) => e.stopPropagation()}
          onContextMenu={(e) => e.preventDefault()}
        >
          {menu.kind === 'file' && (
            <MenuItem
              label="在右侧打开"
              onClick={() => {
                setMenu(null)
                onSelect(menuPath)
              }}
            />
          )}
          {menu.kind === 'file' && onInsertRef && (
            <MenuItem
              label={insertRefLabel || '插入到输入文档'}
              onClick={() => {
                setMenu(null)
                onInsertRef(menuPath)
              }}
            />
          )}
          {menu.kind === 'file' && onOpenHistory && (
            <MenuItem
              label="查看历史版本"
              onClick={() => {
                setMenu(null)
                onOpenHistory(menuPath)
              }}
            />
          )}
          {menu.kind === 'file' && (onInsertRef || onOpenHistory) && <MenuSep />}
          {shellApi?.revealInFolder && (
            <MenuItem
              label="在文件资源管理器中显示"
              onClick={() => {
                setMenu(null)
                void shellApi.revealInFolder?.(wsPath, menuPath)
              }}
            />
          )}
          {shellApi?.openPath && (
            <MenuItem
              label="用默认程序打开"
              onClick={() => {
                setMenu(null)
                void shellApi.openPath?.(wsPath, menuPath).then((r) => {
                  if (r && !r.ok && r.error) showNotice(r.error)
                })
              }}
            />
          )}
          {shellApi?.openTerminal && (
            <MenuItem
              label="在终端中打开"
              onClick={() => {
                setMenu(null)
                void shellApi.openTerminal?.(wsPath, menuPath).then((r) => {
                  if (r && !r.ok && r.error) showNotice(r.error)
                })
              }}
            />
          )}
          {(shellApi?.revealInFolder || shellApi?.openPath || shellApi?.openTerminal) && (
            <MenuSep />
          )}
          {wsPath && (
            <MenuItem
              label="复制路径"
              onClick={() => {
                setMenu(null)
                copyText(absPathOf(wsPath, menuPath))
                showNotice('已复制路径')
              }}
            />
          )}
          <MenuItem
            label="复制相对路径"
            onClick={() => {
              setMenu(null)
              copyText(menuPath)
              showNotice('已复制相对路径')
            }}
          />
          <MenuSep />
          <MenuItem label="重命名…" onClick={startRename} />
          <MenuItem label="删除" danger onClick={startDelete} />
        </div>
      )}

      {dialog && (
        <div
          className="fixed inset-0 z-[120] flex items-center justify-center"
          style={{ background: 'rgba(0,0,0,0.35)' }}
          onMouseDown={() => {
            if (!busy) setDialog(null)
          }}
        >
          <div
            className="w-[320px] max-w-[92vw] rounded-xl border p-4 flex flex-col gap-3 shadow-2xl"
            style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}
            onMouseDown={(e) => e.stopPropagation()}
          >
            {dialog.kind === 'rename' ? (
              <>
                <div className="text-sm font-medium" style={{ color: 'var(--text)' }}>
                  重命名{dialog.isDir ? '文件夹' : '文件'}
                </div>
                <input
                  autoFocus
                  value={renameValue}
                  onChange={(e) => setRenameValue(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void submitRename()
                  }}
                  className="w-full px-2.5 py-1.5 rounded-lg border text-xs outline-none select-text"
                  style={{
                    background: 'var(--bg-secondary)',
                    borderColor: 'var(--border)',
                    color: 'var(--text)',
                  }}
                />
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setDialog(null)}
                    className="px-3 py-1.5 rounded-lg text-xs"
                    style={{ background: 'var(--card-bg)', color: 'var(--text-secondary)' }}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void submitRename()}
                    className="px-3 py-1.5 rounded-lg text-xs text-white"
                    style={{ background: 'var(--accent)', opacity: busy ? 0.6 : 1 }}
                  >
                    {busy ? '处理中…' : '确定'}
                  </button>
                </div>
              </>
            ) : (
              <>
                <div className="text-sm font-medium" style={{ color: 'var(--text)' }}>
                  删除{dialog.isDir ? '文件夹' : '文件'}
                </div>
                <div className="text-xs leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                  确定删除「{dialog.name}」{dialog.isDir ? '及其中的所有内容' : ''}吗？此操作不可撤销。
                </div>
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setDialog(null)}
                    className="px-3 py-1.5 rounded-lg text-xs"
                    style={{ background: 'var(--card-bg)', color: 'var(--text-secondary)' }}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void submitDelete()}
                    className="px-3 py-1.5 rounded-lg text-xs text-white"
                    style={{ background: 'var(--danger)', opacity: busy ? 0.6 : 1 }}
                  >
                    {busy ? '删除中…' : '删除'}
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {notice && (
        <div
          className="fixed bottom-4 left-4 z-[130] px-3 py-1.5 rounded-lg text-xs text-white shadow-lg pointer-events-none"
          style={{ background: 'var(--text-secondary)' }}
        >
          {notice}
        </div>
      )}
    </div>
  )
}

function TreeNodeRow({
  node,
  prefix,
  depth,
  selected,
  onSelect,
  onToggleSelect,
  onContextMenu,
  wsPath,
  refreshToken,
}: {
  node: TreeNode
  prefix: string
  depth: number
  selected: Set<string>
  onSelect: (path: string) => void
  onToggleSelect: (path: string) => void
  onContextMenu: (path: string, kind: 'file' | 'dir', x: number, y: number) => void
  wsPath: string
  refreshToken: number
}) {
  const [open, setOpen] = useState(false)
  const [children, setChildren] = useState<TreeNode[]>(node.children || [])
  const [loading, setLoading] = useState(false)
  const path = joinPath(prefix, node.name)
  const isSelected = selected.has(path)
  const indent = 8 + depth * 14

  useEffect(() => {
    if (node.children) setChildren(node.children)
  }, [node.children])

  // 刷新信号变化时：已展开的懒加载目录重新拉取子节点，避免删除/重命名/AI 写入后仍显示旧缓存
  const lastRefreshToken = useRef(refreshToken)
  useEffect(() => {
    if (lastRefreshToken.current === refreshToken) return
    lastRefreshToken.current = refreshToken
    if (!open || !node.hasChildren || !wsPath) return
    let alive = true
    fetchSubTree(wsPath, path)
      .then((sub) => {
        if (alive) setChildren(sub)
      })
      .catch(() => {
        /* 目录可能已被删除，交由父级刷新移除该节点 */
      })
    return () => {
      alive = false
    }
  }, [refreshToken, open, node.hasChildren, wsPath, path])

  const handleToggle = useCallback(async () => {
    if (node.type !== 'dir') return
    if (!open && !loading && children.length === 0 && node.hasChildren && wsPath) {
      setLoading(true)
      try {
        const sub = await fetchSubTree(wsPath, path)
        setChildren(sub)
      } catch (e) {
        console.warn('[FileTree] failed to load subtree:', e)
      }
      setLoading(false)
    }
    setOpen((v) => !v)
  }, [open, loading, children.length, node.hasChildren, node.type, wsPath, path])

  if (node.type === 'dir') {
    const dirHasSelected = hasSelectedChild(path, selected)
    return (
      <div>
        <div
          className="flex items-center h-7 rounded cursor-pointer pr-1 hover:bg-[var(--card-bg)]"
          style={{ paddingLeft: indent, color: dirHasSelected ? 'var(--accent)' : 'var(--text-secondary)' }}
          onClick={handleToggle}
          onContextMenu={(e) => {
            e.preventDefault()
            e.stopPropagation()
            onContextMenu(path, 'dir', e.clientX, e.clientY)
          }}
          title={`${path}（可拖拽到输入文档引用）`}
          draggable
          onDragStart={(e) => {
            e.dataTransfer.setData('application/x-moe-work-file', path)
            e.dataTransfer.setData('text/plain', path)
            e.dataTransfer.effectAllowed = 'copy'
          }}
        >
          <span className="w-5 h-full flex items-center justify-center shrink-0">
            {loading ? (
              <RotateCw size={12} className="animate-spin" style={{ color: 'var(--text-tertiary)' }} />
            ) : open ? (
              <ChevronDown size={14} style={{ color: 'var(--text-tertiary)' }} />
            ) : (
              <ChevronRight size={14} style={{ color: 'var(--text-tertiary)' }} />
            )}
          </span>
          <span className={`truncate flex-1 ${dirHasSelected ? 'font-medium' : ''}`}>{node.name}</span>
          {dirHasSelected && (
            <span
              className="ml-auto mr-1 w-1.5 h-1.5 rounded-full shrink-0"
              style={{ background: 'var(--accent)' }}
            />
          )}
        </div>
        {open && children.length > 0 && (
          <div>
            {children.map((child) => (
              <TreeNodeRow
                key={child.name}
                node={child}
                prefix={path}
                depth={depth + 1}
                selected={selected}
                onSelect={onSelect}
                onToggleSelect={onToggleSelect}
                onContextMenu={onContextMenu}
                wsPath={wsPath}
                refreshToken={refreshToken}
              />
            ))}
          </div>
        )}
        {open && !loading && children.length === 0 && (
          <div
            className="h-6 flex items-center text-[11px]"
            style={{ paddingLeft: indent + 20, color: 'var(--text-tertiary)' }}
          >
            空文件夹
          </div>
        )}
      </div>
    )
  }

  const { Icon, color } = getFileIconSpec(node.name)
  return (
    <div
      className="flex items-center h-7 rounded cursor-pointer pr-1 hover:bg-[var(--card-bg)]"
      style={{ paddingLeft: indent, color: 'var(--text)' }}
      title={`${path}（可拖拽到输入文档引用）`}
      draggable
      onDragStart={(e) => {
        e.dataTransfer.setData('application/x-moe-work-file', path)
        e.dataTransfer.setData('text/plain', path)
        e.dataTransfer.effectAllowed = 'copy'
      }}
      onContextMenu={(e) => {
        e.preventDefault()
        e.stopPropagation()
        onContextMenu(path, 'file', e.clientX, e.clientY)
      }}
      onClick={() => onSelect(path)}
    >
      <span className="w-5 h-full flex items-center justify-center shrink-0">
        <Icon size={14} style={{ color }} />
      </span>
      <span className="truncate flex-1">{node.name}</span>
      <button
        type="button"
        className="ml-auto mr-1 w-4 h-4 flex items-center justify-center rounded-full shrink-0 group"
        title={isSelected ? '移出上下文' : '加入上下文'}
        onClick={(e) => {
          e.stopPropagation()
          onToggleSelect(path)
        }}
      >
        {isSelected ? (
          <span className="w-1.5 h-1.5 rounded-full" style={{ background: 'var(--accent)' }} />
        ) : (
          <span
            className="w-1.5 h-1.5 rounded-full opacity-0 group-hover:opacity-60 transition-opacity"
            style={{ border: '1px solid var(--text-tertiary)' }}
          />
        )}
      </button>
    </div>
  )
}
