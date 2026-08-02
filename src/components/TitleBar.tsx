import type { CSSProperties, MouseEvent } from 'react'

// 自定义顶栏：仅 Electron（IPC）模式渲染
// 布局：[logo] MOE Agent [MOE Agent▾][编辑(E)▾][窗口(W)▾][帮助(H)▾] ...... [系统窗口按钮 overlay]
// 整栏可拖拽（-webkit-app-region: drag），按钮/ logo 标记 no-drag 保持可点击

const MENUS = ['MOE Agent', '编辑(E)', '窗口(W)', '帮助(H)'] as const

const dragStyle = { WebkitAppRegion: 'drag' } as CSSProperties
const noDragStyle = { WebkitAppRegion: 'no-drag' } as CSSProperties

export default function TitleBar() {
  // 仅 Electron 模式（preload 注入了 electronAPI.api）渲染自定义顶栏
  if (!window.electronAPI?.api) return null

  const onMenu = (label: string, e: MouseEvent<HTMLButtonElement>) => {
    const rect = e.currentTarget.getBoundingClientRect()
    // 按钮左下角相对鼠标的视口偏移；主进程用 cursor 屏幕坐标 + 此偏移 = 按钮屏幕位置
    window.electronAPI!.menu!.popup(label, {
      dx: rect.left - e.clientX,
      dy: rect.bottom - e.clientY,
    })
  }

  return (
    <div
      className="flex items-center h-9 px-2 select-none shrink-0"
      style={{
        ...dragStyle,
        background: 'var(--bg)',
        borderBottom: '1px solid var(--border)',
      }}
    >
      {/* logo：inline SVG，蓝紫渐变 M 字母 */}
      <svg width="18" height="18" viewBox="0 0 24 24" className="mr-2 shrink-0" style={noDragStyle}>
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
      <span
        className="text-sm font-semibold mr-3 shrink-0"
        style={{ color: 'var(--text)' }}
      >
        MOE Agent
      </span>

      {/* 菜单按钮组：点击弹出原生子菜单（主进程 popup） */}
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

      {/* 右侧拖拽留白：系统窗口按钮（最小化/最大化/关闭）由 titleBarOverlay 叠加在此区域 */}
      <div className="flex-1" />
    </div>
  )
}
