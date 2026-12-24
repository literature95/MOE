// self-improving · ERM 查询视图（Obsidian 原生图谱风格，只读，主题自适应）
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ErmGroup, ErmNode, SelfImprovingErmSnapshot } from '../api-self-improving'
import {
  DEFAULT_FORCE_PARAMS,
  ForceEngine,
  resolveGraphTheme,
  screenRadius,
  type Camera,
  type ForceParams,
} from './obsidian-graph-engine'
import { paintErmGraph } from './erm-graph-paint'
import { buildErmGraph, ermGroupColor, matchErmQuery } from './erm-graph-model'
import { ErmDetailPanel, ErmSettingsPanel, type ErmLang } from './SelfImprovingErmPanels'

interface Props {
  snap: SelfImprovingErmSnapshot
  showToast: (msg: string) => void
  onExport: () => void
  groupOrder?: ErmGroup[]
  entityOrder?: string[]
  groupsLabel?: string
  toolbar?: React.ReactNode
  minimal?: boolean
  forceDefaults?: ForceParams
}

const ERM_FORCE_DEFAULTS: ForceParams = { ...DEFAULT_FORCE_PARAMS, centerForce: 0.05, repelForce: 260, linkDistance: 80 }

function zoomBoost(scale: number): number {
  return 0.85 + 0.15 * Math.min(scale, 2.5)
}

function seedPositions(nodes: ErmNode[]): Map<string, { x: number; y: number }> {
  const map = new Map<string, { x: number; y: number }>()
  const ns = nodes.filter((n) => n.entityType === 'Namespace')
  ns.forEach((n, i) => {
    const a = (i / Math.max(ns.length, 1)) * Math.PI * 2
    map.set(n.id, { x: Math.cos(a) * 180, y: Math.sin(a) * 180 })
  })
  let s = 42
  for (const n of nodes) {
    if (n.entityType === 'Namespace') continue
    s = (s * 1103515245 + 12345) % 2147483647
    const rnd = (s & 0xffff) / 0xffff
    const anchor = (n.scope && ns.find((x) => x.label === n.scope)) || ns[0]
    const ax = anchor ? map.get(anchor.id)?.x || 0 : 0
    const ay = anchor ? map.get(anchor.id)?.y || 0 : 0
    const a = rnd * Math.PI * 2
    const r = 35 + (1 - rnd) * 85
    map.set(n.id, { x: ax + Math.cos(a) * r, y: ay + Math.sin(a) * r })
  }
  return map
}

export default function SelfImprovingErmGraph({
  snap,
  showToast,
  onExport,
  groupOrder,
  entityOrder,
  groupsLabel,
  toolbar,
  minimal = false,
  forceDefaults = ERM_FORCE_DEFAULTS,
}: Props) {
  const wrapRef = useRef<HTMLDivElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const searchRef = useRef<HTMLInputElement | null>(null)

  const [query, setQuery] = useState('')
  const [queryOpen, setQueryOpen] = useState(false)
  const [cmdOpen, setCmdOpen] = useState(false)
  const [cmdHits, setCmdHits] = useState<Set<string> | null>(null)
  const [hiddenGroups, setHiddenGroups] = useState<Set<ErmGroup>>(new Set())
  const [hiddenEntities, setHiddenEntities] = useState<Set<string>>(new Set())
  const [hiddenRels, setHiddenRels] = useState<Set<string>>(new Set())
  const [sizeFactor, setSizeFactor] = useState(1)
  const [linkWidthFactor, setLinkWidthFactor] = useState(1)
  const [textFade, setTextFade] = useState(0.35)
  const [colorLinks, setColorLinks] = useState(true)
  const [showArrows, setShowArrows] = useState(true)
  const [forces, setForces] = useState<ForceParams>({ ...forceDefaults })
  const forcesRef = useRef<ForceParams>({ ...forceDefaults })
  const [settingsOpen, setSettingsOpen] = useState(true)
  const [lang, setLang] = useState<ErmLang>('both')
  const [zoomPct, setZoomPct] = useState(100)
  const [theme, setTheme] = useState(resolveGraphTheme)
  const [hoverId, setHoverId] = useState<string | null>(null)
  const [focusId, setFocusId] = useState<string | null>(null)

  const graphData = useMemo(() => buildErmGraph(snap), [snap])
  const nodeMap = useMemo(() => new Map(graphData.nodes.map((n) => [n.id, n])), [graphData])

  const hiddenIds = useMemo(() => {
    const s = new Set<string>()
    for (const n of graphData.nodes) {
      if (hiddenGroups.has(n.group) || hiddenEntities.has(n.entityType)) s.add(n.id)
    }
    return s
  }, [graphData, hiddenGroups, hiddenEntities])

  const searchHits = useMemo(() => {
    if (!query.trim()) return null
    return new Set(graphData.nodes.filter((n) => matchErmQuery(n, query, graphData.adj)).map((n) => n.id))
  }, [graphData, query])

  const activeSet = useMemo(() => {
    if (searchHits) return searchHits
    if (cmdHits) return cmdHits
    const fid = hoverId || focusId
    if (!fid) return null
    const s = new Set<string>([fid])
    for (const a of graphData.adj.get(fid) || []) s.add(a.id)
    return s
  }, [searchHits, cmdHits, hoverId, focusId, graphData])

  const camRef = useRef<Camera>({ x: 0, y: 0, scale: 1 })
  const animRef = useRef<{ from: Camera; to: Camera; start: number; dur: number } | null>(null)
  const engineRef = useRef<ForceEngine<ErmNode, string> | null>(null)
  const sizeRef = useRef({ w: 900, h: 600 })
  const pendingFitRef = useRef(true)
  const dragRef = useRef<
    | { kind: 'node'; id: string; startSX: number; startSY: number; moved: boolean }
    | { kind: 'pan'; startSX: number; startSY: number; origX: number; origY: number; moved: boolean }
    | null
  >(null)

  const stateRef = useRef({ theme, hiddenIds, hiddenRels, activeSet, searchHits, hoverId, focusId, sizeFactor, linkWidthFactor, textFade, colorLinks, showArrows, allLabels: minimal })
  stateRef.current = { theme, hiddenIds, hiddenRels, activeSet, searchHits, hoverId, focusId, sizeFactor, linkWidthFactor, textFade, colorLinks, showArrows, allLabels: minimal }

  useEffect(() => {
    const syncTheme = () => setTheme(resolveGraphTheme())
    syncTheme()
    const mo = new MutationObserver(syncTheme)
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] })
    return () => mo.disconnect()
  }, [])

  useEffect(() => {
    const old = engineRef.current
    const prevPos = new Map(old ? old.nodes.map((n) => [n.id, { x: n.x, y: n.y }]) : [])
    const seeds = seedPositions(graphData.nodes)
    for (const [id, p] of seeds) if (!prevPos.has(id)) prevPos.set(id, p)
    const eng = new ForceEngine<ErmNode, string>(graphData.nodes, graphData.renderEdges, prevPos)
    eng.params = { ...forcesRef.current }
    const fresh = !old || old.nodes.length === 0
    eng.warmup(fresh ? 300 : 40)
    if (fresh || graphData.nodes.some((n) => !prevPos.has(n.id))) pendingFitRef.current = true
    engineRef.current = eng
    pendingFitRef.current = true
    setCmdHits(null)
  }, [graphData])

  const animateCamera = useCallback((to: Camera, dur = 300) => {
    const next = { ...to, scale: Math.max(0.15, Math.min(4, to.scale)) }
    if (dur <= 0) {
      camRef.current = next
      animRef.current = null
    } else {
      animRef.current = { from: { ...camRef.current }, to: next, start: performance.now(), dur }
    }
  }, [])

  const fitView = useCallback((dur = 380) => {
    const eng = engineRef.current
    const { w, h } = sizeRef.current
    const s = stateRef.current
    const visible = eng ? eng.nodes.filter((n) => !s.hiddenIds.has(n.id)) : []
    if (!visible.length) {
      animateCamera({ x: 0, y: 0, scale: 1 }, dur)
      return
    }
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity
    for (const n of visible) {
      minX = Math.min(minX, n.x)
      maxX = Math.max(maxX, n.x)
      minY = Math.min(minY, n.y)
      maxY = Math.max(maxY, n.y)
    }
    const bw = Math.max(60, maxX - minX)
    const bh = Math.max(60, maxY - minY)
    const scale = Math.max(0.15, Math.min(2.2, Math.min((w - 220) / bw, (h - 170) / bh)))
    animateCamera({ x: (minX + maxX) / 2, y: (minY + maxY) / 2, scale }, dur)
  }, [animateCamera])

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
        if (ctx) paintErmGraph(ctx, eng, { width: w, height: h, dpr, cam: camRef.current, ...stateRef.current })
        const pct = Math.round(camRef.current.scale * 100)
        setZoomPct((prev) => (prev === pct ? prev : pct))
      }
      raf = requestAnimationFrame(loop)
    }
    raf = requestAnimationFrame(loop)
    return () => cancelAnimationFrame(raf)
  }, [fitView])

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
      camRef.current = { x: wx - (mx - rect.width / 2) / next, y: wy - (my - rect.height / 2) / next, scale: next }
      animRef.current = null
    }
    canvas.addEventListener('wheel', onWheel, { passive: false })
    return () => canvas.removeEventListener('wheel', onWheel)
  }, [])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (document.activeElement as HTMLElement | null)?.tagName || ''
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setCmdOpen((v) => !v)
      } else if (e.key === '/' && !['INPUT', 'TEXTAREA', 'SELECT'].includes(tag)) {
        e.preventDefault()
        searchRef.current?.focus()
      } else if (e.key === 'Escape' && cmdOpen) {
        setCmdOpen(false)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [cmdOpen])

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

  const focusNodeById = (id: string, zoomIn: boolean) => {
    const n = engineRef.current?.byId.get(id)
    if (!n) return
    setFocusId(id)
    setHoverId(null)
    setQuery('')
    setCmdHits(null)
    setQueryOpen(false)
    setCmdOpen(false)
    if (zoomIn) animateCamera({ x: n.x, y: n.y, scale: Math.max(camRef.current.scale, 1.5) }, 400)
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
    setQueryOpen(false)
    setCmdOpen(false)
    if (hit) dragRef.current = { kind: 'node', id: hit.id, startSX: sx, startSY: sy, moved: false }
    else dragRef.current = { kind: 'pan', startSX: sx, startSY: sy, origX: camRef.current.x, origY: camRef.current.y, moved: false }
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
        camRef.current = { ...cam, x: drag.origX - (sx - drag.startSX) / cam.scale, y: drag.origY - (sy - drag.startSY) / cam.scale }
        animRef.current = null
      }
      return
    }
    const nextHover = hitTest(sx, sy)?.id || null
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
      const n = engineRef.current?.byId.get(drag.id)
      if (n) {
        n.fx = null
        n.fy = null
      }
      if (!drag.moved && n) {
        setFocusId(n.id)
        setHoverId(null)
        setQuery('')
        setCmdHits(null)
      }
    } else if (!drag.moved) {
      setFocusId(null)
      setHoverId(null)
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

  const runRelayout = () => {
    const eng = engineRef.current
    if (!eng) return
    const seeds = seedPositions(eng.nodes)
    for (const n of eng.nodes) {
      const p = seeds.get(n.id)
      if (p) {
        n.x = p.x
        n.y = p.y
        n.vx = 0
        n.vy = 0
      }
    }
    eng.reheat(1)
    eng.warmup(160)
    fitView(450)
  }

  const runCommand = (cmd: string) => {
    setCmdOpen(false)
    if (cmd === 'stats') {
      const s = snap.stats
      showToast(
        `📊 Self-Improving 分层统计\nHOT：${s.hot} 条 · WARM：${s.warm} 条 · COLD：${s.cold} 条\nPending 待确认：${s.pending} 条 · 命名空间：${s.namespaces} 个\n上次维护：${snap.heartbeat ? `${snap.heartbeat.lastRunAt}（${snap.heartbeat.lastResult}）` : '暂无心跳记录'}`
      )
    } else if (cmd === 'recent') {
      const ids = new Set(graphData.nodes.filter((n) => n.entityType === 'CorrectionEvent').map((n) => n.id))
      setCmdHits(ids)
      setFocusId(null)
      showToast(`what changed recently：已高亮 ${ids.size} 条 CorrectionEvent 纠正事件`)
    } else if (cmd === 'forget') {
      showToast('forget X 需要用户二次确认；当前为只读 ERM 审计视图，请在对话中下达指令执行。')
    } else {
      onExport()
    }
  }

  const zoomStep = (factor: number) => {
    const cam = camRef.current
    animateCamera({ ...cam, scale: Math.max(0.15, Math.min(4, cam.scale * factor)) }, 200)
  }

  const focusNode = focusId ? nodeMap.get(focusId) || null : null
  const panelRightOffset = settingsOpen ? 280 : 12
  const matchedList = useMemo(() => {
    if (!query.trim()) return []
    return graphData.nodes.filter((n) => matchErmQuery(n, query, graphData.adj)).slice(0, 8)
  }, [graphData, query])

  const visibleNodeCount = graphData.nodes.length - hiddenIds.size
  const visibleEdgeCount = graphData.edges.filter((e) => !hiddenRels.has(e.kind)).length

  return (
    <div className="relative w-full h-full overflow-hidden select-none" style={{ background: 'var(--card-bg)', color: 'var(--text)' }}>
      {/* 画布容器（右侧让出设置栏） */}
      <div
        ref={wrapRef}
        className="absolute top-0 bottom-0 left-0 transition-all duration-200"
        style={{ right: settingsOpen ? 268 : 0, background: 'var(--card-bg)' }}
      >
        <canvas
          ref={canvasRef}
          className="block w-full h-full"
          style={{ cursor: hoverId ? 'pointer' : 'default', touchAction: 'none' }}
          onPointerDown={onCanvasPointerDown}
          onPointerMove={onCanvasPointerMove}
          onPointerUp={onCanvasPointerUp}
          onPointerCancel={onCanvasPointerUp}
        />
      </div>

      {/* 左上搜索 + 命令按钮 */}
      <div className="absolute top-3 left-3 z-30 flex items-start gap-2">
        <div className="relative">
          <div
            className="w-[224px] h-8 flex items-center gap-2 px-2.5 rounded-md border shadow-lg"
            style={{ background: 'var(--card-bg)', borderColor: query ? 'var(--accent)' : 'var(--border)' }}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" className="opacity-50 shrink-0">
              <circle cx="11" cy="11" r="7" />
              <line x1="16.5" y1="16.5" x2="21" y2="21" />
            </svg>
            <input
              ref={searchRef}
              value={query}
              onChange={(e) => {
                setQuery(e.target.value)
                setQueryOpen(true)
                setCmdHits(null)
              }}
              onFocus={() => setQueryOpen(true)}
              onBlur={() => setTimeout(() => setQueryOpen(false), 180)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  setQuery('')
                  searchRef.current?.blur()
                } else if (e.key === 'Enter') {
                  if (matchedList[0]) focusNodeById(matchedList[0].id, true)
                  else showToast('未找到匹配的节点（支持 group:/tier:/status:/scope:/rel: 语法）')
                }
              }}
              placeholder="Search..."
              autoComplete="off"
              spellCheck={false}
              className="flex-1 min-w-0 bg-transparent border-none outline-none text-[13px]"
              style={{ color: 'var(--text)' }}
            />
            {query && (
              <button onClick={() => setQuery('')} className="text-xs opacity-50 hover:opacity-100" title="清空">
                ✕
              </button>
            )}
          </div>
          {queryOpen && (
            <div
              className="absolute top-9 left-0 w-[268px] rounded-lg border shadow-2xl p-1.5 z-40"
              style={{ background: 'var(--card-bg)', borderColor: 'var(--border)' }}
            >
              {query.trim() ? (
                matchedList.length ? (
                  matchedList.map((n) => (
                    <button
                      key={n.id}
                      onMouseDown={(e) => {
                        e.preventDefault()
                        focusNodeById(n.id, true)
                      }}
                      className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-left text-xs hover:bg-black/5 dark:hover:bg-white/5"
                    >
                      <span className="w-2 h-2 rounded-full shrink-0" style={{ background: ermGroupColor(n.group, theme.dark) }} />
                      <span className="flex-1 min-w-0 truncate" style={{ color: 'var(--text)' }}>{n.label}</span>
                      <span className="text-[10px]" style={{ color: 'var(--text-tertiary)' }}>{n.group}</span>
                    </button>
                  ))
                ) : (
                  <div className="px-2 py-2 text-xs" style={{ color: 'var(--text-tertiary)' }}>无匹配节点</div>
                )
              ) : !minimal ? (
                <div className="px-1.5 py-1">
                  <div className="text-[10px] mb-1.5" style={{ color: 'var(--text-tertiary)' }}>
                    快捷过滤（支持 key:value 组合查询）：
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {['tier:HOT', 'status:pending', 'group:warm', 'rel:overrides', 'rel:derived_from', 'type:Namespace'].map((q) => (
                      <button
                        key={q}
                        onMouseDown={(e) => {
                          e.preventDefault()
                          setQuery(q)
                          searchRef.current?.focus()
                        }}
                        className="px-1.5 py-0.5 rounded text-[10.5px] font-mono border"
                        style={{ background: 'var(--bg-secondary)', borderColor: 'var(--border)', color: 'var(--accent)' }}
                      >
                        {q}
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}
            </div>
          )}
        </div>

        {toolbar}

        <div className="relative">
          <button
            onClick={() => setCmdOpen((v) => !v)}
            className="h-8 px-2.5 flex items-center gap-1.5 rounded-md border shadow-lg text-[12px]"
            style={{ background: 'var(--card-bg)', borderColor: cmdOpen ? 'var(--accent)' : 'var(--border)', color: 'var(--text-secondary)' }}
            title="命令菜单 (Ctrl/⌘ + K)"
          >
            <span className="font-semibold">⌘</span>
            <span>命令</span>
          </button>
          {cmdOpen && (
            <div
              className="absolute top-10 left-0 w-[248px] p-1 rounded-lg border shadow-2xl"
              style={{ background: 'var(--card-bg)', borderColor: 'var(--border)' }}
            >
              {([
                ['stats', 'memory stats', '分层统计'],
                ['recent', 'what changed recently', '最近纠正'],
                ['forget', 'forget X', '需确认 · 只读'],
                ['export', 'export memory', '导出 JSON'],
              ] as Array<readonly [string, string, string]>).map(([key, label, hint]) => (
                <button
                  key={key}
                  onClick={() => runCommand(key)}
                  className="w-full text-left px-2.5 py-2 rounded text-[12px] hover:bg-black/5 dark:hover:bg-white/5 whitespace-nowrap"
                  style={{ color: 'var(--text)' }}
                >
                  {label}
                  <span className="ml-2 text-[10.5px]" style={{ color: 'var(--text-tertiary)' }}>{hint}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* 左下状态 */}
      <div
        className="absolute left-3 bottom-2.5 z-[5] px-2 py-0.5 text-[11px] rounded pointer-events-none"
        style={{ color: 'var(--text-tertiary)', background: 'var(--card-bg)', border: '1px solid var(--border)', fontVariantNumeric: 'tabular-nums' }}
      >
        {visibleNodeCount === graphData.nodes.length ? `${graphData.nodes.length}` : `${visibleNodeCount}/${graphData.nodes.length}`} 节点 · {visibleEdgeCount} 连接
        {snap.heartbeat ? ` · HB ${snap.heartbeat.lastResult === 'HEARTBEAT_OK' ? 'OK' : 'reviewed'}` : ''}
        {focusId ? ` · 聚焦：${nodeMap.get(focusId)?.label || focusId}` : searchHits ? ` · 匹配：${searchHits.size}` : cmdHits ? ` · 命令高亮：${cmdHits.size}` : ''}
      </div>

      {/* 右下缩放 */}
      <div
        className="absolute bottom-3 z-10 flex items-center gap-1 p-1 rounded-[7px] border shadow-lg transition-all duration-200"
        style={{ right: panelRightOffset, background: 'var(--card-bg)', borderColor: 'var(--border)' }}
      >
        <button onClick={() => zoomStep(1 / 1.25)} title="缩小" className="w-[26px] h-[26px] grid place-items-center rounded text-[15px] hover:bg-black/5 dark:hover:bg-white/10" style={{ color: 'var(--text-secondary)' }}>−</button>
        <span className="min-w-[42px] text-center text-[11px]" style={{ color: 'var(--text-secondary)', fontVariantNumeric: 'tabular-nums' }}>{zoomPct}%</span>
        <button onClick={() => zoomStep(1.25)} title="放大" className="w-[26px] h-[26px] grid place-items-center rounded text-[15px] hover:bg-black/5 dark:hover:bg-white/10" style={{ color: 'var(--text-secondary)' }}>+</button>
        <button onClick={() => fitView(400)} title="适应视图" className="px-2 h-[26px] rounded text-[11.5px] hover:bg-black/5 dark:hover:bg-white/10" style={{ color: 'var(--text)' }}>适应</button>
      </div>

      {!settingsOpen && (
        <button
          onClick={() => setSettingsOpen(true)}
          title="打开设置"
          className="absolute top-3 right-3 z-30 w-8 h-8 grid place-items-center rounded-md border shadow-lg"
          style={{ background: 'var(--card-bg)', borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
            <circle cx="12" cy="12" r="3" />
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06-.06a2 2 0 1 1-2.83-2.83l.06.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1-1.51H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
          </svg>
        </button>
      )}

      {settingsOpen && (
        <ErmSettingsPanel
          nodes={graphData.nodes}
          hiddenGroups={hiddenGroups}
          onToggleGroup={(g) =>
            setHiddenGroups((prev) => {
              const next = new Set(prev)
              if (next.has(g)) next.delete(g)
              else next.add(g)
              return next
            })
          }
          hiddenEntities={hiddenEntities}
          onToggleEntity={(t) =>
            setHiddenEntities((prev) => {
              const next = new Set(prev)
              if (next.has(t)) next.delete(t)
              else next.add(t)
              return next
            })
          }
          hiddenRels={hiddenRels}
          onToggleRel={(k) =>
            setHiddenRels((prev) => {
              const next = new Set(prev)
              if (next.has(k)) next.delete(k)
              else next.add(k)
              return next
            })
          }
          relCounts={graphData.relCounts}
          sizeFactor={sizeFactor}
          onSizeFactor={setSizeFactor}
          linkWidthFactor={linkWidthFactor}
          onLinkWidthFactor={setLinkWidthFactor}
          textFade={textFade}
          onTextFade={setTextFade}
          colorLinks={colorLinks}
          onColorLinks={setColorLinks}
          showArrows={showArrows}
          onShowArrows={setShowArrows}
          forces={forces}
          onForce={applyForces}
          onRelayout={runRelayout}
          onFitView={() => fitView(400)}
          onCollapse={() => setSettingsOpen(false)}
          groupOrder={groupOrder}
          entityOrder={entityOrder}
          groupsLabel={groupsLabel}
          lang={lang}
          onLang={setLang}
        />
      )}

      {focusNode && (
        <ErmDetailPanel
          node={focusNode}
          adj={graphData.adj.get(focusNode.id) || []}
          nodeMap={nodeMap}
          panelRight={panelRightOffset}
          onClose={() => {
            setFocusId(null)
          }}
          onFocusNode={(id) => focusNodeById(id, true)}
        />
      )}
    </div>
  )
}
