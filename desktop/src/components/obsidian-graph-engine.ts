// Obsidian 原生图谱 · 力导向物理引擎 + Canvas 渲染（零依赖，参数对齐参考 force-graph / d3-force）
import { groupColor, type GraphEdge, type GraphNode } from './expert-graph-model'

export interface GraphTheme {
  dark: boolean
  bg: string
  text: string
  textSecondary: string
  textTertiary: string
  accent: string
}

export function resolveGraphTheme(): GraphTheme {
  const dark = document.documentElement.classList.contains("dark")
  const cs = getComputedStyle(document.documentElement)
  const pick = (name: string, fb: string) => (cs.getPropertyValue(name).trim() || fb)
  return {
    dark,
    bg: pick("--card-bg", dark ? "#18181b" : "#ffffff"),
    text: pick("--text", dark ? "#e4e4e7" : "#18181b"),
    textSecondary: pick("--text-secondary", dark ? "#a1a1aa" : "#71717a"),
    textTertiary: pick("--text-tertiary", dark ? "#71717a" : "#a1a1aa"),
    accent: pick("--accent", dark ? "#6b83ff" : "#4d6bfe"),
  }
}

export interface ForceParams {
  centerForce: number // 0 ~ 0.3，默认 0.08
  repelForce: number // 50 ~ 400，默认 160（电荷排斥强度取负）
  linkForce: number // 0.2 ~ 2，默认 1
  linkDistance: number // 20 ~ 100，默认 40
}

export const DEFAULT_FORCE_PARAMS: ForceParams = {
  centerForce: 0.06,
  repelForce: 300,
  linkForce: 1,
  linkDistance: 90,
}

export interface NodeBase {
  id: string
  label: string
  deg: number
}

export type SimNode<T extends NodeBase = GraphNode> = T & {
  x: number
  y: number
  vx: number
  vy: number
  fx?: number | null
  fy?: number | null
}

export interface SimLink<T extends NodeBase = GraphNode, K = GraphEdge['kind']> {
  source: SimNode<T>
  target: SimNode<T>
  kind: K
}

const ALPHA_DECAY = 0.022
const ALPHA_MIN = 0.001
export const STOP_ALPHA = 0.0001
const VELOCITY_DECAY = 0.35
const DISTANCE_MAX_SQ = 600 * 600

// 确定性伪随机（mulberry32）：让初始分布自然散开又可在刷新后复现
function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export class ForceEngine<T extends NodeBase = GraphNode, K = GraphEdge['kind']> {
  nodes: SimNode<T>[] = []
  links: SimLink<T, K>[] = []
  byId = new Map<string, SimNode<T>>()
  adj = new Map<string, Set<string>>()
  params: ForceParams = { ...DEFAULT_FORCE_PARAMS }
  alpha = 1

  constructor(
    graphNodes: T[],
    graphEdges: Array<{ source: string; target: string; kind: K }>,
    prevPositions?: Map<string, { x: number; y: number }>
  ) {
    const rnd = mulberry32(20261224)
    for (const n of graphNodes) {
      const prev = prevPositions?.get(n.id)
      const angle = rnd() * Math.PI * 2
      const radius = 30 + rnd() * 180
      this.nodes.push({
        ...n,
        x: prev ? prev.x : Math.cos(angle) * radius,
        y: prev ? prev.y : Math.sin(angle) * radius,
        vx: 0,
        vy: 0,
        fx: null,
        fy: null,
      })
      this.adj.set(n.id, new Set())
    }
    this.byId = new Map(this.nodes.map((n) => [n.id, n]))
    for (const e of graphEdges) {
      const s = this.byId.get(e.source)
      const t = this.byId.get(e.target)
      if (!s || !t || s === t) continue
      this.links.push({ source: s, target: t, kind: e.kind })
      this.adj.get(s.id)!.add(t.id)
      this.adj.get(t.id)!.add(s.id)
    }
  }

  neighborsOf(id: string): Set<string> {
    return this.adj.get(id) || new Set()
  }

  reheat(value = 0.8): void {
    this.alpha = Math.max(this.alpha, value)
  }

  warmup(ticks: number): void {
    for (let i = 0; i < ticks; i++) this.tick()
  }

  tick(): boolean {
    if (this.alpha < ALPHA_MIN) return false
    const { centerForce, repelForce, linkForce, linkDistance } = this.params
    this.alpha += (0 - this.alpha) * ALPHA_DECAY

    // 连线弹簧力（与 d3-force link 一致的速度 Verlet 方式）
    for (const l of this.links) {
      const s = l.source
      const t = l.target
      const dx = t.x + t.vx - s.x - s.vx
      const dy = t.y + t.vy - s.y - s.vy
      const len = Math.sqrt(dx * dx + dy * dy) || 1
      const b = ((len - linkDistance) / len) * this.alpha * linkForce
      t.vx -= dx * b
      t.vy -= dy * b
      s.vx += dx * b
      s.vy += dy * b
    }

    // 电荷排斥力（distanceMax = 600）
    const nodes = this.nodes
    for (let i = 0; i < nodes.length; i++) {
      const a = nodes[i]
      for (let j = i + 1; j < nodes.length; j++) {
        const b = nodes[j]
        let dx = b.x + b.vx - a.x - a.vx
        let dy = b.y + b.vy - a.y - a.vy
        let l2 = dx * dx + dy * dy
        if (l2 >= DISTANCE_MAX_SQ) continue
        if (l2 < 1) {
          dx = (i % 3) - 1 || 0.5
          dy = (j % 3) - 1 || -0.5
          l2 = dx * dx + dy * dy
        }
        const len = Math.sqrt(l2)
        const minGap = 52
        const overlapBoost = len < minGap ? (minGap - len) * 0.06 : 0
        const f = (repelForce * this.alpha) / l2 + overlapBoost / len
        const fx = (dx / len) * f
        const fy = (dy / len) * f
        a.vx -= fx
        a.vy -= fy
        b.vx += fx
        b.vy += fy
      }
    }

    // 自定义中心力：拉向全体节点均值（参考 HTML applyForces 实现）
    if (nodes.length) {
      let cx = 0
      let cy = 0
      for (const n of nodes) {
        cx += n.x
        cy += n.y
      }
      cx /= nodes.length
      cy /= nodes.length
      const k = centerForce * this.alpha
      for (const n of nodes) {
        n.vx -= (n.x - cx) * k
        n.vy -= (n.y - cy) * k
      }
    }

    // 速度衰减 + 位置积分（拖拽节点固定 fx/fy）
    const damp = 1 - VELOCITY_DECAY
    for (const n of nodes) {
      n.vx *= damp
      n.vy *= damp
      if (n.fx != null) {
        n.x = n.fx
        n.vx = 0
      } else {
        n.x += n.vx
      }
      if (n.fy != null) {
        n.y = n.fy
        n.vy = 0
      } else {
        n.y += n.vy
      }
      if (!Number.isFinite(n.x) || !Number.isFinite(n.y)) {
        n.x = (Math.random() - 0.5) * 40
        n.y = (Math.random() - 0.5) * 40
        n.vx = 0
        n.vy = 0
      }
    }
    return this.alpha >= ALPHA_MIN
  }
}

export function hexA(hex: string, a: number): string {
  const h = hex.replace('#', '')
  const n = parseInt(h, 16)
  const r = (n >> 16) & 255
  const g = (n >> 8) & 255
  const b = n & 255
  return `rgba(${r},${g},${b},${a})`
}

export interface Camera {
  x: number // 屏幕中心对应的世界坐标
  y: number
  scale: number
}

export interface PaintOptions {
  width: number
  height: number
  dpr: number
  cam: Camera
  hiddenIds: Set<string>
  activeSet: Set<string> | null
  searchHits: Set<string> | null
  hoverId: string | null
  focusId: string | null
  sizeFactor: number
  linkWidthFactor: number
  textFade: number
  theme: GraphTheme
}

export function screenRadius(node: NodeBase): number {
  return 2.4 + Math.sqrt(Math.max(node.deg, 1)) * 0.72
}

function zoomBoost(scale: number): number {
  return 0.85 + 0.15 * Math.min(scale, 2.5)
}

const TAU = Math.PI * 2

/** 与参考 HTML paintNode 对齐的 Canvas 绘制 */
export function paintGraph(ctx: CanvasRenderingContext2D, engine: ForceEngine<GraphNode, GraphEdge['kind']>, o: PaintOptions): void {
  const { width, height, dpr, cam } = o
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.globalAlpha = 1
  const T = o.theme
  ctx.fillStyle = T.bg
  ctx.fillRect(0, 0, width, height)

  ctx.translate(width / 2, height / 2)
  ctx.scale(cam.scale, cam.scale)
  ctx.translate(-cam.x, -cam.y)

  // 连线：普通 0.105 / 激活 0.42 / 淡化 0.025 / 隐藏 0.018
  ctx.lineCap = 'round'
  for (const l of engine.links) {
    const s = l.source
    const t = l.target
    const sHid = o.hiddenIds.has(s.id)
    const tHid = o.hiddenIds.has(t.id)
    const bothActive = !!o.activeSet && o.activeSet.has(s.id) && o.activeSet.has(t.id)
    if (sHid || tHid) ctx.strokeStyle = T.dark ? "rgba(255,255,255,0.018)" : "rgba(0,0,0,0.02)"
    else if (o.activeSet)
      ctx.strokeStyle = bothActive
        ? T.dark ? "rgba(220,225,235,0.45)" : "rgba(24,24,27,0.4)"
        : T.dark ? "rgba(255,255,255,0.025)" : "rgba(0,0,0,0.03)"
    else ctx.strokeStyle = T.dark ? "rgba(255,255,255,0.11)" : "rgba(0,0,0,0.13)"

    const activeW = !!(bothActive || (!o.activeSet && (s.id === o.hoverId || t.id === o.hoverId || s.id === o.focusId || t.id === o.focusId)))
    ctx.lineWidth = (activeW ? 1.15 : 0.75) * o.linkWidthFactor / cam.scale
    ctx.beginPath()
    ctx.moveTo(s.x, s.y)
    ctx.lineTo(t.x, t.y)
    ctx.stroke()
  }

  const labelQueue: Array<{ node: SimNode<GraphNode>; r: number; color: string; forcedLabel: boolean; hidden: boolean; active: boolean }> = []
  for (const node of engine.nodes) {
    const hidden = o.hiddenIds.has(node.id)
    const active = !hidden && (!o.activeSet || o.activeSet.has(node.id))
    const isHover = node.id === o.hoverId
    const isFocus = node.id === o.focusId
    const color = groupColor(node.kind, T.dark)
    const r = (screenRadius(node) * o.sizeFactor * zoomBoost(cam.scale)) / cam.scale
    const alpha = hidden ? 0.025 : active ? 1 : 0.16

    ctx.globalAlpha = alpha
    if ((isHover || isFocus) && !hidden) {
      const glowR = r * 2.8
      const grad = ctx.createRadialGradient(node.x, node.y, r * 0.4, node.x, node.y, glowR)
      grad.addColorStop(0, hexA(color, T.dark ? 0.34 : 0.22))
      grad.addColorStop(1, hexA(color, 0))
      ctx.fillStyle = grad
      ctx.beginPath()
      ctx.arc(node.x, node.y, glowR, 0, TAU)
      ctx.fill()
    }

    ctx.beginPath()
    ctx.arc(node.x, node.y, r, 0, TAU)
    ctx.fillStyle = color
    ctx.fill()
    ctx.strokeStyle = T.dark ? 'rgba(0,0,0,0.55)' : 'rgba(255,255,255,0.9)'
    ctx.lineWidth = T.dark ? 0.75 / cam.scale : 1.5 / cam.scale
    ctx.stroke()

    // 待人工确认：细琥珀外环（不遮挡原生圆点风格）
    if (node.reviewRequired && !hidden) {
      ctx.globalAlpha = Math.max(alpha, 0.5) * (active ? 1 : 0.4)
      ctx.beginPath()
      ctx.arc(node.x, node.y, r + 2.4 / cam.scale, 0, TAU)
      ctx.lineWidth = 1.15 / cam.scale
      ctx.strokeStyle = '#f59e0b'
      ctx.stroke()
      ctx.globalAlpha = alpha
    }

    if (isFocus && !hidden) {
      ctx.beginPath()
      ctx.arc(node.x, node.y, r + 4.2 / cam.scale, 0, TAU)
      ctx.lineWidth = 1.2 / cam.scale
      ctx.strokeStyle = T.dark ? 'rgba(255,255,255,0.85)' : 'rgba(24,24,27,0.65)'
      ctx.stroke()
    }

    labelQueue.push({ node, r, color, forcedLabel: isHover || isFocus || !!(o.searchHits && o.searchHits.has(node.id)), hidden, active })
  }

  // 标签层：统一用屏幕坐标 11.5px 绘制（文字不随缩放变形），按优先级做包围盒碰撞剔除
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  const placed: Array<{ x0: number; y0: number; x1: number; y1: number }> = []
  const fontPx = 11.5
  ctx.font = `${fontPx}px Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif`
  ctx.textAlign = "center"
  ctx.textBaseline = "top"

  const candidates = labelQueue
    .filter((c) => {
      if (c.hidden || !c.active) return false
      if (c.forcedLabel || c.node.kind === "core" || c.node.deg >= 10) return true
      if (c.node.deg >= 3) return true
      return cam.scale > 1.5
    })
    .sort((a, b) => Number(b.forcedLabel) - Number(a.forcedLabel) || Number(b.node.kind === "core") - Number(a.node.kind === "core") || b.node.deg - a.node.deg)

  for (const c of candidates) {
    const sx = (c.node.x - cam.x) * cam.scale + width / 2
    const sy = (c.node.y - cam.y) * cam.scale + height / 2
    const rs = (c.r * cam.scale)
    const tw = ctx.measureText(c.node.label).width
    const ty = sy + rs + 4
    const box = { x0: sx - tw / 2 - 4, y0: ty - 1, x1: sx + tw / 2 + 4, y1: ty + fontPx + 4 }
    const hit = placed.some((b) => !(box.x1 < b.x0 || box.x0 > b.x1 || box.y1 < b.y0 || box.y0 > b.y1))
    if (hit && !c.forcedLabel) continue
    placed.push(box)

    const threshold = 0.2 + o.textFade * 0.9
    const fade = Math.max(0, Math.min(1, (cam.scale - threshold) / 0.4))
    const labelAlpha = c.forcedLabel || c.node.kind === "core" || c.node.deg >= 10 ? 1 : Math.max(0.2, fade * 0.85)
    ctx.globalAlpha = labelAlpha
    ctx.shadowBlur = 0
    ctx.shadowOffsetY = 0
    if (T.dark) {
      ctx.shadowColor = "rgba(0,0,0,0.95)"
      ctx.shadowBlur = 3
      ctx.shadowOffsetY = 1
      ctx.fillStyle = c.forcedLabel ? "#ffffff" : "rgba(220,221,222,0.92)"
      ctx.fillText(c.node.label, sx, ty)
      ctx.shadowBlur = 0
      ctx.shadowOffsetY = 0
    } else {
      ctx.lineJoin = "round"
      ctx.lineWidth = 3.5
      ctx.strokeStyle = T.bg === "#ffffff" ? "rgba(255,255,255,0.95)" : hexA(T.bg === "white" ? "#ffffff" : T.bg, 0.95)
      ctx.strokeText(c.node.label, sx, ty)
      ctx.fillStyle = c.forcedLabel ? T.text : T.textSecondary
      if (c.forcedLabel || c.node.kind === "core") ctx.fillStyle = T.text
      ctx.fillText(c.node.label, sx, ty)
    }
  }
  ctx.globalAlpha = 1
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
}
