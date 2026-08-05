import { useEffect, useState } from 'react'
import { Minus, Square, X, Copy } from 'lucide-react'
import type { CSSProperties, MouseEvent } from 'react'

const MENUS = ['MOE Agent', '编辑(E)', '窗口(W)', '帮助(H)'] as const

const dragStyle = { WebkitAppRegion: 'drag' } as CSSProperties
const noDragStyle = { WebkitAppRegion: 'no-drag' } as CSSProperties

// frameless 模式下的自定义标题栏：包含菜单 + 窗口控制按钮
export default function WindowChrome() {
  const [isMax, setIsMax] = useState(false)
  const api = (window as unknown as { electronAPI?: {
    window: { minimize: () => void; toggleMaximize: () => void; close: () => void; onStateChange: (cb: (v: boolean) => void) => () => void }
    menu: { popup: (label: string, pos: { dx: number; dy: number }) => void }
  } }).electronAPI

  useEffect(() => {
    if (!api?.window?.onStateChange) return
    const off = api.window.onStateChange((v) => setIsMax(v))
    return off
  }, [api])

  // 非 Electron 环境不显示
  if (!api?.window) return null

  const onMenu = (label: string, e: MouseEvent<HTMLButtonElement>) => {
    if (!api?.menu) return
    const rect = e.currentTarget.getBoundingClientRect()
    api.menu.popup(label, {
      dx: rect.left - e.clientX,
      dy: rect.bottom - e.clientY,
    })
  }

  return (
    <div
      className="flex items-center select-none shrink-0"
      style={{
        ...dragStyle,
        background: 'var(--bg)',
        height: 32,
      }}
    >
      {/* Logo */}
      <div className="flex items-center px-2" style={noDragStyle}>
        <svg width="18" height="18" viewBox="0 0 24 24" className="shrink-0">
          <defs>
            <linearGradient id="moe-logo-grad" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0%" stopColor="#3b82f6" />
              <stop offset="100%" stopColor="#8b5cf6" />
            </linearGradient>
          </defs>
          <rect width="24" height="24" rx="5" fill="url(#moe-logo-grad)" />
          <text x="12" y="17" textAnchor="middle" fontSize="14" fontWeight="700" fill="#fff">
            M
          </text>
        </svg>
      </div>

      {/* 菜单按钮组 */}
      <div className="flex items-center gap-0.5" style={noDragStyle}>
        {MENUS.map((label) => (
          <button
            key={label}
            onClick={(e) => onMenu(label, e)}
            className="px-2 h-7 text-xs rounded-md transition-colors hover:bg-[var(--bg-secondary)]"
            style={{ color: 'var(--text)' }}
          >
            {label}
          </button>
        ))}
      </div>

      {/* 中间拖拽区 */}
      <div className="flex-1" style={dragStyle} />

      {/* 窗口控制按钮 */}
      <div
        className="flex"
        style={{ WebkitAppRegion: 'no-drag' as unknown as React.CSSProperties, height: '100%' }}
      >
        <ChromeButton onClick={() => api.window.minimize()} title="最小化">
          <Minus size={14} />
        </ChromeButton>
        <ChromeButton onClick={() => api.window.toggleMaximize()} title={isMax ? '还原' : '最大化'}>
          {isMax ? <Copy size={12} /> : <Square size={12} />}
        </ChromeButton>
        <ChromeButton onClick={() => api.window.close()} title="关闭" danger>
          <X size={14} />
        </ChromeButton>
      </div>
    </div>
  )
}

function ChromeButton({
  onClick,
  title,
  children,
  danger,
}: {
  onClick: () => void
  title: string
  children: React.ReactNode
  danger?: boolean
}) {
  return (
    <button
      onClick={onClick}
      title={title}
      className="flex items-center justify-center transition-colors"
      style={{
        width: 46,
        height: 32,
        color: 'var(--text-secondary)',
        background: 'transparent',
        border: 'none',
        cursor: 'pointer',
      }}
      onMouseEnter={(e) => {
        if (danger) e.currentTarget.style.background = 'rgba(232, 17, 35, 0.9)'
        else e.currentTarget.style.background = 'var(--bg-secondary)'
        if (danger) e.currentTarget.style.color = '#fff'
      }}
      onMouseLeave={(e) => {
        e.currentTarget.style.background = 'transparent'
        e.currentTarget.style.color = 'var(--text-secondary)'
      }}
    >
      {children}
    </button>
  )
}
