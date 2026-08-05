import { useState, useCallback } from 'react'
import { fetchSubTree } from '../api'

const FILE_ICONS: Record<string, string> = {
  '.ts': '📘',
  '.tsx': '📘',
  '.js': '📙',
  '.jsx': '📙',
  '.py': '🐍',
  '.md': '📝',
  '.json': '📋',
  '.css': '🎨',
  '.html': '🌐',
  '.yaml': '⚙️',
  '.yml': '⚙️',
  '.toml': '⚙️',
  '.txt': '📄',
  '.csv': '📊',
  '.xml': '📄',
  '.sql': '🗃️',
  '.png': '🖼️',
  '.jpg': '🖼️',
  '.gif': '🖼️',
  '.svg': '🖼️',
  '.zip': '📦',
  '.tar': '📦',
  '.gz': '📦',
}

export function getFileIcon(name: string): string {
  const ext = name.match(/\.[^.]+$/)?.[0]?.toLowerCase()
  return ext ? FILE_ICONS[ext] || '📄' : '📄'
}

interface TreeNode {
  name: string
  type: 'file' | 'dir'
  size?: number
  children?: TreeNode[]
  hasChildren?: boolean
}

export default function FileTree({
  tree,
  selected,
  onSelect,
  onToggleSelect,
  wsPath = '',
}: {
  tree: TreeNode[]
  selected: Set<string>
  onSelect: (path: string) => void
  onToggleSelect: (path: string) => void
  wsPath?: string
}) {
  return (
    <div className="text-xs">
      {tree.map((node) => (
        <TreeNodeRow
          key={node.name}
          node={node}
          prefix=""
          selected={selected}
          onSelect={onSelect}
          onToggleSelect={onToggleSelect}
          wsPath={wsPath}
        />
      ))}
    </div>
  )
}

function TreeNodeRow({
  node,
  prefix,
  selected,
  onSelect,
  onToggleSelect,
  wsPath,
}: {
  node: TreeNode
  prefix: string
  selected: Set<string>
  onSelect: (path: string) => void
  onToggleSelect: (path: string) => void
  wsPath: string
}) {
  const [open, setOpen] = useState(false)
  const [children, setChildren] = useState<TreeNode[]>(node.children || [])
  const [loading, setLoading] = useState(false)
  const path = prefix ? `${prefix}/${node.name}` : node.name
  const isSelected = selected.has(path)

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
    setOpen(!open)
  }, [open, loading, children.length, node.hasChildren, node.type, wsPath, path])

  if (node.type === 'dir') {
    return (
      <div>
        <div
          className="flex items-center gap-0.5 px-1 h-6 rounded cursor-pointer hover:opacity-70"
          style={{ color: 'var(--text-secondary)' }}
          onClick={handleToggle}
        >
          <span className="w-3 text-center text-[10px]">
            {loading ? '⟳' : open ? '▾' : '▸'}
          </span>
          <span className="shrink-0">📁</span>
          <span className="truncate font-medium flex-1">{node.name}</span>
        </div>
        {open && children.length > 0 && (
          <div className="ml-3">
            {children.map((child) => (
              <TreeNodeRow
                key={child.name}
                node={child}
                prefix={path}
                selected={selected}
                onSelect={onSelect}
                onToggleSelect={onToggleSelect}
                wsPath={wsPath}
              />
            ))}
          </div>
        )}
      </div>
    )
  }

  return (
    <div
      className="flex items-center gap-0.5 px-1 h-6 rounded cursor-pointer"
      style={{
        color: 'var(--text)',
        background: isSelected ? 'var(--accent)' : 'transparent',
      }}
      onMouseEnter={(e) => {
        if (!isSelected) (e.currentTarget as HTMLElement).style.background = 'var(--card-bg)'
      }}
      onMouseLeave={(e) => {
        if (!isSelected) (e.currentTarget as HTMLElement).style.background = 'transparent'
      }}
    >
      <span
        className="shrink-0 w-3 text-center cursor-pointer text-[10px]"
        onClick={(e) => {
          e.stopPropagation()
          onToggleSelect(path)
        }}
        style={{ color: isSelected ? '#fff' : 'var(--text-tertiary)' }}
      >
        {isSelected ? '◉' : '○'}
      </span>
      <span className="shrink-0">{getFileIcon(node.name)}</span>
      <span className="truncate flex-1" onClick={() => onSelect(path)}>
        {node.name}
      </span>
      {node.size != null && (
        <span
          className="text-[10px] shrink-0"
          style={{ color: 'var(--text-tertiary)' }}
        >
          {node.size > 1024 ? `${(node.size / 1024).toFixed(1)}k` : `${node.size}B`}
        </span>
      )}
    </div>
  )
}
