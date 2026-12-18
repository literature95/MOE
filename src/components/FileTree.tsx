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
import { fetchSubTree } from '../api'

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

export default function FileTree({
  tree,
  selected,
  onSelect,
  onToggleSelect,
  wsPath = '',
  loading = false,
  collapseKey = 0,
}: {
  tree: TreeNode[]
  selected: Set<string>
  onSelect: (path: string) => void
  onToggleSelect: (path: string) => void
  wsPath?: string
  loading?: boolean
  collapseKey?: number
}) {
  const [rootOpen, setRootOpen] = useState(true)
  const lastCollapseKey = useRef(collapseKey)

  useEffect(() => {
    setRootOpen(true)
  }, [wsPath])

  useEffect(() => {
    if (collapseKey !== lastCollapseKey.current) {
      lastCollapseKey.current = collapseKey
      setRootOpen(false)
    }
  }, [collapseKey])

  const rootName = rootNameOf(wsPath)
  const rootHasSelected = selected.size > 0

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
                wsPath={wsPath}
              />
            ))
          )}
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
  wsPath,
}: {
  node: TreeNode
  prefix: string
  depth: number
  selected: Set<string>
  onSelect: (path: string) => void
  onToggleSelect: (path: string) => void
  wsPath: string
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
          title={path}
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
                wsPath={wsPath}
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
