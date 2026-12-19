import { useId } from 'react'

interface MoeLogoProps {
  size?: number
  className?: string
}

/** MOE 品牌 Logo：蓝紫渐变圆角方块 + 白色 M（与桌面端标题栏一致） */
export function MoeLogo({ size = 24, className }: MoeLogoProps) {
  // 每实例独立渐变 id，避免同页多处渲染时 def 冲突
  const gradId = `moe-logo-${useId().replace(/:/g, '')}`
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      className={`shrink-0 ${className || ''}`}
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={gradId} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#3b82f6" />
          <stop offset="100%" stopColor="#8b5cf6" />
        </linearGradient>
      </defs>
      <rect width="24" height="24" rx="5" fill={`url(#${gradId})`} />
      <text x="12" y="17" textAnchor="middle" fontSize="14" fontWeight="700" fill="#fff">
        M
      </text>
    </svg>
  )
}

export default MoeLogo
