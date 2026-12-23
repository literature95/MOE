// 专家知识底座 · Obsidian 原生图谱视图（按参考《Obsidian 原生图谱视图.html》复刻）
// 暗色 #1e1e1e 画布 + 小圆点/细线/按度数标签淡入 + 实时力导向；左上搜索、左下状态、右下缩放、右侧 Graph settings
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  saveExpertSupplementSkills,
  type ExpertInfo,
  type ExpertKnowledgeSnapshot,
} from '../api-experts'
import { buildExpertGraph, type GraphNodeKind } from './expert-graph-model'
import {
  resolveGraphTheme,
  DEFAULT_FORCE_PARAMS,
  ForceEngine,
  paintGraph,
  screenRadius,
  type Camera,
  type ForceParams,
} from './obsidian-graph-engine'
import type { KnowledgeSelection } from './ExpertDocInspector'
import { GraphDetailCard, GraphSettingsPanel } from './ExpertGraphPanels'

interface Props {
  expert: ExpertInfo
  snap: ExpertKnowledgeSnapshot | null
  coreText: string
  height?: number
  onReload: () => Promise<void>
  onOpenInList: (sel: KnowledgeSelection) => void
  setMessage: (s: string) => void
}

const HEIGHT_DEFAULT = 620

function zoomBoost(scale: number): number {
  return 0.85 + 0.15 * Math.min(scale, 2.5)
}

export default function ExpertNativeGraph({
  expert,
  snap,
  coreText,
  height = HEIGHT_DEFAULT,
  onReload,
  onOpenInList,
  setMessage,
}: Props) {
  const wrapRef = useRef<HTMLDivElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const searchRef = useRef<HTMLInputElement | null>(null)

  const [query, setQuery] = useState('')
  const [hiddenGroups, setHiddenGroups] = useState<Set<GraphNodeKind>>(new Set())
  const [onlyPending, setOnlyPending] = useState(false)
  const [sizeFactor, setSizeFactor] = useState(1)
  const [linkWidthFactor, setLinkWidthFactor] = useState(1)
  const [textFade, setTextFade] = useState(0.35)
  const [forces, setForces] = useState<ForceParams>({ ...DEFAULT_FORCE_PARAMS })
  const forcesRef = useRef<ForceParams>({ ...DEFAULT_FORCE_PARAMS })
  const [settingsOpen, setSettingsOpen] = useState(true)
  const [zoomPct, setZoomPct] = useState(100)
  const [theme, setTheme] = useState(resolveGraphTheme)

  const [hoverId, setHoverId] = useState<string | null>(null)
  const [focusId, setFocusId] = useState<string | null>(null)
  const [sel, setSel] = useState<KnowledgeSelection | null>(null)

  const [, setSkillBusy] = useState(false)

  const graphData = useMemo(() => buildExpertGraph(snap, coreText), [snap, coreText])

  const adj = useMemo(() => {
    const m = new Map<string, Set<string>>()
    for (const n of graphData.nodes) m.set(n.id, new Set())
    for (const e of graphData.edges) {
      m.get(e.source)?.add(e.target)
      m.get(e.target)?.add(e.source)
    }
    return m
  }, [graphData])

  const hiddenIds = useMemo(() => {
    const s = new Set<string>()
    for (const n of graphData.nodes) {
      if (hiddenGroups.has(n.kind) || (onlyPending && !n.reviewRequired && n.kind !== 'core')) s.add(n.id)
    }
    return s
  }, [graphData, hiddenGroups, onlyPending])

  const searchHits = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return null
    return new Set(graphData.nodes.filter((n) => n.label.toLowerCase().includes(q)).map((n) => n.id))
  }, [graphData, query])

  const activeSet = useMemo(() => {
    if (searchHits) return searchHits
    const fid = hoverId || focusId
    if (!fid) return null
    return new Set([fid, ...(adj.get(fid) || new Set<string>())])
  }, [searchHits, hoverId, focusId, adj])

  const camRef = useRef<Camera>({ x: 0, y: 0, scale: 1 })
  const animRef = useRef<{ from: Camera; to: Camera; start: number; dur: number } | null>(null)
  const engineRef = useRef<ForceEngine | null>(null)
  const sizeRef = useRef({ w: 800, h: height })
  const dragRef = useRef<
    | { kind: 'node'; id: string; startSX: number; startSY: number; moved: boolean }
    | { kind: 'pan'; startSX: number; startSY: number; origX: number; origY: number; moved: boolean }
    | null
  >(null)

  const stateRef = useRef({
    theme,
    hiddenIds,
    activeSet,
    searchHits,
    hoverId,
    focusId,
    sizeFactor,
    linkWidthFactor,
    textFade,
  })
  stateRef.current = {
    theme,
    hiddenIds,
    activeSet,
    searchHits,
    hoverId,
    focusId,
    sizeFactor,
    linkWidthFactor,
    textFade,
  }

  useEffect(() => {
    const syncTheme = () => setTheme(resolveGraphTheme())
    syncTheme()
    const mo = new MutationObserver(syncTheme)
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] })
    return () => mo.disconnect()
  }, [])

  // 数据变化时重建引擎：保留已有节点坐标，只让新节点有机融入
  useEffect(() => {
    const old = engineRef.current
    const prevPos = old ? new Map(old.nodes.map((n) => [n.id, { x: n.x, y: n.y }])) : undefined
    const eng = new ForceEngine(graphData.nodes, graphData.edges, prevPos)
    eng.params = { ...forcesRef.current }
    const hadNodes = !!old && old.nodes.length > 0
    if (!hadNodes && graphData.nodes.length > 0) {
      eng.warmup(300)
      pendingFitRef.current = true
    } else {
      eng.warmup(30)
    }
    engineRef.current = eng

    if (focusId && !eng.byId.has(focusId)) {
      setFocusId(null)
      setSel(null)
    }
  }, [graphData]) // eslint-disable-line react-hooks/exhaustive-deps

  const animateCamera = useCallback((to: Camera, dur = 300) => {
    const next = { ...to, scale: Math.max(0.15, Math.min(4, to.scale)) }
    if (dur <= 0) {
      camRef.current = next
      animRef.current = null
    } else {
      animRef.current = { from: { ...camRef.current }, to: next, start: performance.now(), dur }
    }
  }, [])

  const fitView = useCallback(
    (dur = 380) => {
      const eng = engineRef.current
      const { w, h } = sizeRef.current
      const s = stateRef.current
      const visible = eng ? eng.nodes.filter((n) => !s.hiddenIds.has(n.id)) : []
      if (!visible.length) {
        animateCamera({ x: 0, y: 0, scale: 1 }, dur)
        return
      }
      let minX = Infinity
      let maxX = -Infinity
      let minY = Infinity
      let maxY = -Infinity
      for (const n of visible) {
        minX = Math.min(minX, n.x)
        maxX = Math.max(maxX, n.x)
        minY = Math.min(minY, n.y)
        maxY = Math.max(maxY, n.y)
      }
      const bw = Math.max(60, maxX - minX)
      const bh = Math.max(60, maxY - minY)
      const scale = Math.max(0.15, Math.min(4, Math.min((w - 160) / bw, (h - 160) / bh)))
      animateCamera({ x: (minX + maxX) / 2, y: (minY + maxY) / 2, scale }, dur)
    },
    [animateCamera]
  )

  const pendingFitRef = useRef(true)
  useEffect(() => {
    pendingFitRef.current = true
  }, [expert.id])

  // 持续 rAF 循环：推进物理 + 相机动画 + Canvas 绘制
  useEffect(() => {
    let raf = 0
    const loop = (now: number) => {
      const canvas = canvasRef.current
      const eng = engineRef.current
      if (canvas && eng) {
        const { w, h } = sizeRef.current
        const dpr = window.devicePixelRatio || 1
        if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
          canvas.width = Math.round(w * dpr)
          canvas.height = Math.round(h * dpr)
        }
        if (eng.alpha >= 0.001 || dragRef.current?.kind === 'node') eng.tick()
        if (pendingFitRef.current && eng.nodes.length > 0 && sizeRef.current.w > 50) {
          pendingFitRef.current = false
          fitView(0)
        }
        const anim = animRef.current
        if (anim) {
          const t = Math.min(1, (now - anim.start) / anim.dur)
          const ease = 1 - Math.pow(1 - t, 3)
          camRef.current = {
            x: anim.from.x + (anim.to.x - anim.from.x) * ease,
            y: anim.from.y + (anim.to.y - anim.from.y) * ease,
            scale: anim.from.scale + (anim.to.scale - anim.from.scale) * ease,
          }
          if (t >= 1) animRef.current = null
        }
        const ctx = canvas.getContext('2d')
        if (ctx) {
          const s = stateRef.current
          paintGraph(ctx, eng, { width: w, height: h, dpr, cam: camRef.current, ...s })
        }
        const pct = Math.round(camRef.current.scale * 100)
        setZoomPct((prev) => (prev === pct ? prev : pct))
      }
      raf = requestAnimationFrame(loop)
    }
    raf = requestAnimationFrame(loop)
    return () => cancelAnimationFrame(raf)
  }, [fitView])

  // ResizeObserver 同步画布尺寸
  useEffect(() => {
    const el = wrapRef.current
    if (!el) return
    const sync = () => {
      const r = el.getBoundingClientRect()
      sizeRef.current = { w: Math.max(200, r.width), h: Math.max(200, r.height) }
    }
    sync()
    const ro = new ResizeObserver(sync)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // 非 passive 滚轮缩放（以鼠标位置为中心）
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      const rect = canvas.getBoundingClientRect()
      const mx = e.clientX - rect.left
      const my = e.clientY - rect.top
      const cam = camRef.current
      const wx = (mx - rect.width / 2) / cam.scale + cam.x
      const wy = (my - rect.height / 2) / cam.scale + cam.y
      const next = Math.max(0.15, Math.min(4, cam.scale * (e.deltaY < 0 ? 1.12 : 0.89)))
      camRef.current = {
        x: wx - (mx - rect.width / 2) / next,
        y: wy - (my - rect.height / 2) / next,
        scale: next,
      }
      animRef.current = null
    }
    canvas.addEventListener('wheel', onWheel, { passive: false })
    return () => canvas.removeEventListener('wheel', onWheel)
  }, [])

  // '/' 聚焦搜索框
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (document.activeElement as HTMLElement | null)?.tagName || ''
      if (e.key === '/' && !['INPUT', 'TEXTAREA', 'SELECT'].includes(tag)) {
        e.preventDefault()
        searchRef.current?.focus()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const screenToWorld = (sx: number, sy: number) => {
    const { w, h } = sizeRef.current
    const cam = camRef.current
    return { x: (sx - w / 2) / cam.scale + cam.x, y: (sy - h / 2) / cam.scale + cam.y }
  }

  const hitTest = (sx: number, sy: number) => {
    const eng = engineRef.current
    if (!eng) return null
    const { w, h } = sizeRef.current
    const cam = camRef.current
    for (let i = eng.nodes.length - 1; i >= 0; i--) {
      const n = eng.nodes[i]
      if (stateRef.current.hiddenIds.has(n.id)) continue
      const nsx = (n.x - cam.x) * cam.scale + w / 2
      const nsy = (n.y - cam.y) * cam.scale + h / 2
      const r = screenRadius(n) * stateRef.current.sizeFactor * zoomBoost(cam.scale)
      if (Math.hypot(sx - nsx, sy - nsy) <= Math.max(r + 5, 10)) return n
    }
    return null
  }

  const selectionForNode = (n: { kind: GraphNodeKind; id: string; path?: string }): KnowledgeSelection => {
    if (n.kind === 'core') return { type: 'core' }
    if (n.kind === 'skill') return { type: 'skill', name: n.path || n.id.replace(/^skill:/, '') }
    if (n.kind === 'source') return { type: 'source', path: n.path || '' }
    return { type: 'doc', path: n.path || n.id }
  }

  const focusNodeById = (id: string, zoomIn: boolean) => {
    const eng = engineRef.current
    const n = eng?.byId.get(id)
    if (!n) return
    setFocusId(id)
    setHoverId(null)
    setSel(selectionForNode(n))
    setQuery('')
    if (zoomIn) {
      animateCamera({ x: n.x, y: n.y, scale: Math.max(camRef.current.scale, 1.6) }, 400)
    }
  }

  const onCanvasPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect()
    const sx = e.clientX - rect.left
    const sy = e.clientY - rect.top
    try {
      e.currentTarget.setPointerCapture(e.pointerId)
    } catch {
      /* 合成事件兼容 */
    }
    const hit = hitTest(sx, sy)
    if (hit) {
      dragRef.current = { kind: 'node', id: hit.id, startSX: sx, startSY: sy, moved: false }
    } else {
      dragRef.current = { kind: 'pan', startSX: sx, startSY: sy, origX: camRef.current.x, origY: camRef.current.y, moved: false }
    }
  }

  const onCanvasPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect()
    const sx = e.clientX - rect.left
    const sy = e.clientY - rect.top
    const drag = dragRef.current
    if (drag) {
      if (Math.hypot(sx - drag.startSX, sy - drag.startSY) > 3) drag.moved = true
      if (drag.kind === 'node') {
        const eng = engineRef.current
        const n = eng?.byId.get(drag.id)
        if (eng && n) {
          const wpt = screenToWorld(sx, sy)
          n.fx = wpt.x
          n.fy = wpt.y
          eng.reheat(0.3)
        }
      } else {
        const cam = camRef.current
        camRef.current = {
          ...cam,
          x: drag.origX - (sx - drag.startSX) / cam.scale,
          y: drag.origY - (sy - drag.startSY) / cam.scale,
        }
        animRef.current = null
      }
      return
    }
    const hit = hitTest(sx, sy)
    const nextHover = hit ? hit.id : null
    if (nextHover !== hoverId) setHoverId(nextHover)
  }

  const onCanvasPointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    try {
      e.currentTarget.releasePointerCapture(e.pointerId)
    } catch {
      /* 忽略 */
    }
    const drag = dragRef.current
    dragRef.current = null
    if (!drag) return
    if (drag.kind === 'node') {
      const eng = engineRef.current
      const n = eng?.byId.get(drag.id)
      if (n) {
        n.fx = null
        n.fy = null
      }
      if (!drag.moved) {
        if (n) {
          setFocusId(n.id)
          setSel(selectionForNode(n))
        }
      }
    } else if (!drag.moved) {
      // 点击背景：取消聚焦并关闭详情卡（与参考 onBackgroundClick 一致）
      setFocusId(null)
      setHoverId(null)
      setSel(null)
    }
  }

  const zoomStep = (factor: number) => {
    const cam = camRef.current
    animateCamera({ ...cam, scale: Math.max(0.15, Math.min(4, cam.scale * factor)) }, 200)
  }

  const onSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') {
      setQuery('')
      searchRef.current?.blur()
    } else if (e.key === 'Enter') {
      const q = query.trim().toLowerCase()
      if (!q) return
      const hit = graphData.nodes.find((n) => n.label.toLowerCase().includes(q))
      if (hit) focusNodeById(hit.id, true)
    }
  }

  const applyForces = (key: keyof ForceParams, val: number) => {
    const next = { ...forcesRef.current, [key]: val }
    forcesRef.current = next
    setForces(next)
    if (engineRef.current) {
      engineRef.current.params = next
      engineRef.current.reheat(0.75)
    }
  }

  const attachedSkills = snap?.supplementSkills || []

  const applySkills = async (names: string[], importSources: boolean) => {
    setSkillBusy(true)
    setMessage('')
    try {
      const r = await saveExpertSupplementSkills(expert.id, names, importSources)
      await onReload()
      setMessage(
        `已更新技能补充清单（${r.skills.length} 个）` +
          (importSources && r.notePaths.length ? `，导入 ${r.sourcePaths.length} 份原文并生成 ${r.notePaths.length} 篇待审笔记。` : `。`)
      )
    } catch (e) {
      setMessage('技能补充保存失败：' + (e instanceof Error ? e.message : String(e)))
    } finally {
      setSkillBusy(false)
    }
  }

  const panelRightOffset = settingsOpen ? 280 : 12

  return (
    <div
      className="relative w-full rounded-xl border overflow-hidden select-none"
      style={{ height, background: 'var(--card-bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
    >
      <style>{`
        .mgo-btn { background: transparent; color: var(--text-secondary); border: none; cursor: pointer; transition: background .12s, color .12s; }
        .mgo-btn:hover { background: var(--bg-secondary); color: var(--text); }
        .mgo-row:hover { background: var(--bg-secondary); }
        .mgo-panel-btn { background: var(--bg-secondary); border: 1px solid var(--border); color: var(--text); cursor: pointer; transition: background .12s; }
        .mgo-panel-btn:hover { background: var(--bg-tertiary); }
        .mgo-panel-btn:disabled { opacity: .45; cursor: default; }
      `}</style>
      {/* 主画布区域（右侧预留设置栏空间） */}
      <div
        ref={wrapRef}
        className="absolute top-0 bottom-0 left-0 transition-all duration-200"
        style={{ right: settingsOpen ? 268 : 0, background: 'var(--card-bg)' }}
      >
        <canvas
          ref={canvasRef}
          className="block w-full h-full"
          style={{ cursor: hoverId ? 'pointer' : dragRef.current?.kind === 'pan' ? 'grabbing' : 'default', touchAction: 'none' }}
          onPointerDown={onCanvasPointerDown}
          onPointerMove={onCanvasPointerMove}
          onPointerUp={onCanvasPointerUp}
          onPointerCancel={onCanvasPointerUp}
        />
      </div>

      {/* 左上搜索框 */}
      <div
        className="absolute top-3 left-3 z-10 w-[220px] h-8 flex items-center gap-2 px-2.5 rounded-md border shadow-lg"
        style={{ background: 'var(--card-bg)', borderColor: query ? 'var(--accent)' : 'var(--border)', color: 'var(--text)' }}
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" className="opacity-50 shrink-0">
          <circle cx="11" cy="11" r="7" />
          <line x1="16.5" y1="16.5" x2="21" y2="21" />
        </svg>
        <input
          ref={searchRef}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={onSearchKeyDown}
          placeholder="Search..."
          autoComplete="off"
          spellCheck={false}
          className="flex-1 min-w-0 bg-transparent border-none outline-none text-[13px]"
          style={{ color: 'var(--text)' }}
        />
      </div>

      {/* 左下状态 */}
      <div
        className="absolute left-3 bottom-2 z-[5] px-1.5 py-0.5 text-[11px] rounded pointer-events-none"
        style={{ color: 'var(--text-tertiary)', background: 'var(--card-bg)', border: '1px solid var(--border)', fontVariantNumeric: 'tabular-nums' }}
      >
        {graphData.nodes.length} 个节点 · {graphData.edges.length} 条连接
        {focusId ? ` · 聚焦：${focusId}（${adj.get(focusId)?.size || 0} 个关联）` : searchHits ? ` · 匹配：${searchHits.size}` : ''}
      </div>

      {/* 右下缩放控件 */}
      <div
        className="absolute bottom-3 z-10 flex items-center gap-1 p-1 rounded-[7px] border shadow-lg transition-all duration-200"
        style={{ right: panelRightOffset, background: 'var(--card-bg)', borderColor: 'var(--border)' }}
      >
        <button
          onClick={() => zoomStep(1 / 1.25)}
          title="缩小"
          className="mgo-btn w-[26px] h-[26px] grid place-items-center rounded text-[15px]"
        >
          −
        </button>
        <span className="min-w-[42px] text-center text-[11px]" style={{ color: 'var(--text-secondary)', fontVariantNumeric: 'tabular-nums' }}>
          {zoomPct}%
        </span>
        <button
          onClick={() => zoomStep(1.25)}
          title="放大"
          className="mgo-btn w-[26px] h-[26px] grid place-items-center rounded text-[15px]"
        >
          +
        </button>
        <button
          onClick={() => fitView(400)}
          title="适应视图"
          className="mgo-btn px-2 h-[26px] rounded text-[11.5px]"
        >
          适应
        </button>
      </div>

      {/* 收起设置后的齿轮按钮 */}
      {!settingsOpen && (
        <button
          onClick={() => setSettingsOpen(true)}
          title="打开设置"
          className="mgo-panel-btn absolute top-3 right-3 z-30 w-8 h-8 grid place-items-center rounded-md border shadow-lg"
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
            <circle cx="12" cy="12" r="3" />
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06-.06a2 2 0 1 1-2.83-2.83l.06.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1-1.51H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06.06a2 2 0 1 1 2.83 2.83l-.06-.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
          </svg>
        </button>
      )}
      {settingsOpen && (
        <GraphSettingsPanel
          dark={theme.dark}
          nodes={graphData.nodes}
          hiddenGroups={hiddenGroups}
          onToggleGroup={(k) =>
            setHiddenGroups((prev) => {
              const next = new Set(prev)
              if (next.has(k)) next.delete(k)
              else next.add(k)
              return next
            })
          }
          onlyPending={onlyPending}
          onTogglePending={() => setOnlyPending((v) => !v)}
          sizeFactor={sizeFactor}
          onSizeFactor={setSizeFactor}
          linkWidthFactor={linkWidthFactor}
          onLinkWidthFactor={setLinkWidthFactor}
          textFade={textFade}
          onTextFade={setTextFade}
          forces={forces}
          onForce={applyForces}
          onCollapse={() => setSettingsOpen(false)}
        />
      )}

      {sel && sel.type !== 'rawfile' && sel.type !== 'new' && (
        <GraphDetailCard
          dark={theme.dark}
          expertId={expert.id}
          expertVersion={expert.version}
          expertCore={expert.prompt}
          snap={snap}
          sel={sel}
          focusKind={focusId ? engineRef.current?.byId.get(focusId)?.kind ?? null : null}
          height={height}
          onClose={() => {
            setSel(null)
            setFocusId(null)
          }}
          onFocusNode={(id) => focusNodeById(id, false)}
          onReload={onReload}
          onRemoveSkill={(name) => {
            void applySkills(attachedSkills.filter((sk) => sk !== name), false)
            setSel(null)
          }}
          onOpenInList={onOpenInList}
          setMessage={setMessage}
        />
      )}
    </div>
  )
}
