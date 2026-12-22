// 共享的左栏拖拽手柄：统一各主 tab 左栏的视觉与拖拽行为
import type { MouseEvent } from 'react'

interface Props {
  onMouseDown: (e: MouseEvent) => void
  title?: string
}

export default function ResizeHandle({ onMouseDown, title = '拖动调节宽度' }: Props) {
  return (
    <div
      onMouseDown={onMouseDown}
      className="absolute right-0 top-0 bottom-0 z-30 cursor-col-resize group"
      style={{ width: '6px' }}
      title={title}
    >
      <div
        className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 w-0.5 h-8 rounded-full transition-all group-hover:h-12 group-hover:w-1"
        style={{ background: 'var(--text-tertiary)', opacity: 0.3 }}
      />
    </div>
  )
}
