// 通用面板拖拽宽度 hook：合并 ChatPage/EnvironmentPanel/BrowserPanel 三处重复逻辑
import { useEffect, useRef, useState, type MouseEvent } from 'react'

interface Options {
  initialWidth: number
  minWidth: number
  /** 'left' 面板：右拖增宽（clientX - startX）；'right' 面板：左拖增宽（startX - clientX） */
  side: 'left' | 'right'
  onDragStart?: () => void
  onDragEnd?: () => void
}

export function useResizablePanel({
  initialWidth,
  minWidth,
  side,
  onDragStart,
  onDragEnd,
}: Options) {
  const [width, setWidth] = useState(initialWidth)
  const draggingRef = useRef(false)
  const startXRef = useRef(0)
  const startWidthRef = useRef(0)
  // 用 ref 持有最新回调/参数，避免监听器在每次渲染时重建
  const cfgRef = useRef({ minWidth, side, onDragEnd })
  cfgRef.current = { minWidth, side, onDragEnd }

  useEffect(() => {
    const move = (e: globalThis.MouseEvent) => {
      if (!draggingRef.current) return
      const { minWidth: min, side: s } = cfgRef.current
      const delta = s === 'left' ? e.clientX - startXRef.current : startXRef.current - e.clientX
      setWidth(Math.max(min, startWidthRef.current + delta))
    }
    const end = () => {
      if (!draggingRef.current) return
      draggingRef.current = false
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
      cfgRef.current.onDragEnd?.()
    }
    // 常驻监听：未拖动时 move/end 直接返回，无副作用
    document.addEventListener('mousemove', move)
    document.addEventListener('mouseup', end)
    window.addEventListener('blur', end)
    return () => {
      document.removeEventListener('mousemove', move)
      document.removeEventListener('mouseup', end)
      window.removeEventListener('blur', end)
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
    }
  }, [])

  const onResizeStart = (e: MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    draggingRef.current = true
    startXRef.current = e.clientX
    startWidthRef.current = width
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
    onDragStart?.()
  }

  return { width, setWidth, onResizeStart }
}
