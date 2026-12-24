// self-improving ERM · Obsidian 原生风格 Canvas 绘制（主题自适应 + 关系语义配色/虚线/方向箭头）
import type { ErmNode } from '../api-self-improving'
import { hexA, screenRadius, type Camera, type ForceEngine, type GraphTheme, type SimNode } from './obsidian-graph-engine'
import { ermGroupColor, relStyle } from './erm-graph-model'

const TAU = Math.PI * 2

function zoomBoost(scale: number): number {
  return 0.85 + 0.15 * Math.min(scale, 2.5)
}

export interface ErmPaintOptions {
  width: number
  height: number
  dpr: number
  cam: Camera
  hiddenIds: Set<string>
  hiddenRels: Set<string>
  activeSet: Set<string> | null
  searchHits: Set<string> | null
  hoverId: string | null
  focusId: string | null
  sizeFactor: number
  linkWidthFactor: number
  textFade: number
  colorLinks: boolean
  showArrows: boolean
  theme: GraphTheme
  allLabels?: boolean
}

interface Box {
  x0: number
  y0: number
  x1: number
  y1: number
}

function overlaps(b: Box, placed: Box[]): boolean {
  return placed.some((p) => !(b.x1 < p.x0 || b.x0 > p.x1 || b.y1 < p.y0 || b.y0 > p.y1))
}

export function paintErmGraph(ctx: CanvasRenderingContext2D, engine: ForceEngine<ErmNode, string>, o: ErmPaintOptions): void {
  const { width, height, dpr, cam } = o
  const T = o.theme
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.globalAlpha = 1
  ctx.fillStyle = T.bg
  ctx.fillRect(0, 0, width, height)

  ctx.translate(width / 2, height / 2)
  ctx.scale(cam.scale, cam.scale)
  ctx.translate(-cam.x, -cam.y)

  const boost = zoomBoost(cam.scale)
  const worldR = (n: ErmNode) => (screenRadius(n) * o.sizeFactor * boost) / cam.scale
  const anchorId = o.focusId || o.hoverId

  // 1. 关系连线层：按关系类型着色/虚线，聚焦时强化激活边并淡化无关边
  ctx.lineCap = 'round'
  const activeLinkLabels: Array<{ text: string; x: number; y: number; color: string }> = []
  for (const l of engine.links) {
    if (o.hiddenRels.has(l.kind)) continue
    const s = l.source
    const t = l.target
    const sHid = o.hiddenIds.has(s.id)
    const tHid = o.hiddenIds.has(t.id)
    const bothActive = !!o.activeSet && o.activeSet.has(s.id) && o.activeSet.has(t.id)
    const touchesAnchor = !anchorId || s.id === anchorId || t.id === anchorId
    const activeW = o.activeSet ? bothActive && touchesAnchor : s.id === o.hoverId || t.id === o.hoverId || s.id === o.focusId || t.id === o.focusId
    const rel = relStyle(l.kind)

    let stroke: string
    if (sHid || tHid) stroke = T.dark ? 'rgba(255,255,255,0.016)' : 'rgba(0,0,0,0.018)'
    else if (o.activeSet) stroke = activeW ? hexA(rel.color, T.dark ? 0.9 : 0.95) : T.dark ? 'rgba(255,255,255,0.025)' : 'rgba(0,0,0,0.03)'
    else stroke = o.colorLinks ? hexA(rel.color, T.dark ? 0.3 : 0.32) : T.dark ? 'rgba(255,255,255,0.11)' : 'rgba(0,0,0,0.12)'

    ctx.strokeStyle = stroke
    ctx.lineWidth = (activeW ? 1.45 : 0.85) * o.linkWidthFactor / cam.scale
    if (rel.dash.length) ctx.setLineDash(rel.dash.map((d) => d / cam.scale))
    else ctx.setLineDash([])
    ctx.beginPath()
    ctx.moveTo(s.x, s.y)
    ctx.lineTo(t.x, t.y)
    ctx.stroke()

    if (rel.arrow && o.showArrows && (!sHid || activeW) && (!tHid || activeW)) {
      const dx = t.x - s.x
      const dy = t.y - s.y
      const len = Math.hypot(dx, dy)
      if (len > 4) {
        const ux = dx / len
        const uy = dy / len
        const px = -uy
        const py = ux
        const tipDist = worldR(t) + 2.6 / cam.scale
        const tx = t.x - ux * tipDist
        const ty = t.y - uy * tipDist
        const al = (activeW ? 7.5 : 5.8) / cam.scale
        const hw = al * 0.46
        ctx.globalAlpha = activeW ? 0.95 : sHid || tHid ? 0.05 : o.activeSet ? 0.06 : T.dark ? 0.42 : 0.48
        ctx.fillStyle = activeW ? rel.color : o.colorLinks ? rel.color : T.textSecondary
        ctx.beginPath()
        ctx.moveTo(tx, ty)
        ctx.lineTo(tx - ux * al + px * hw, ty - uy * al + py * hw)
        ctx.lineTo(tx - ux * al - px * hw, ty - uy * al - py * hw)
        ctx.closePath()
        ctx.fill()
        ctx.globalAlpha = 1
      }
    }

    if (activeW && (anchorId || (o.searchHits && o.searchHits.size <= 20))) {
      activeLinkLabels.push({
        text: l.kind,
        x: (s.x + t.x) / 2 - cam.x,
        y: (s.y + t.y) / 2 - cam.y,
        color: rel.color,
      })
    }
  }
  ctx.setLineDash([])
  ctx.globalAlpha = 1

  // 2. 节点层：七组 tier/status 着色圆点（Obsidian 原生风）
  const labelQueue: Array<{ node: SimNode<ErmNode>; r: number; color: string; forced: boolean; hidden: boolean; active: boolean }> = []
  for (const node of engine.nodes) {
    const hidden = o.hiddenIds.has(node.id)
    const active = !hidden && (!o.activeSet || o.activeSet.has(node.id))
    const isHover = node.id === o.hoverId
    const isFocus = node.id === o.focusId
    const color = ermGroupColor(node.group, T.dark)
    const r = worldR(node)
    const alpha = hidden ? 0.025 : active ? 1 : 0.15

    ctx.globalAlpha = alpha
    if ((isHover || isFocus) && !hidden) {
      const glowR = r * 3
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
    ctx.strokeStyle = T.dark ? 'rgba(0,0,0,0.55)' : 'rgba(255,255,255,0.92)'
    ctx.lineWidth = (T.dark ? 0.8 : 1.5) / cam.scale
    ctx.stroke()

    // 命名空间节点细外环，作为作用域锚点更易辨认
    if (node.entityType === 'Namespace' && !hidden) {
      ctx.beginPath()
      ctx.arc(node.x, node.y, r + 2.2 / cam.scale, 0, TAU)
      ctx.lineWidth = 1 / cam.scale
      ctx.strokeStyle = hexA(color, 0.5)
      ctx.stroke()
    }

    if (isFocus && !hidden) {
      ctx.beginPath()
      ctx.arc(node.x, node.y, r + 4.2 / cam.scale, 0, TAU)
      ctx.lineWidth = 1.3 / cam.scale
      ctx.strokeStyle = T.dark ? 'rgba(255,255,255,0.88)' : 'rgba(24,24,27,0.68)'
      ctx.stroke()
    }

    labelQueue.push({ node, r, color, forced: isHover || isFocus || !!(o.searchHits && o.searchHits.has(node.id)), hidden, active })
  }

  // 3. 屏幕空间标签层（11.5px，白底深色字/黑底浅色字 + 光晕，AABB 碰撞剔除）
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  const placed: Box[] = []
  const fontPx = 11.5
  ctx.font = `${fontPx}px Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif`
  ctx.textAlign = 'center'
  ctx.textBaseline = 'top'

  const candidates = labelQueue
    .filter((c) => {
      if (c.hidden || !c.active) return false
      if (o.allLabels && cam.scale >= 0.7) return true
      if (c.forced || c.node.entityType === 'Namespace' || c.node.deg >= 8) return true
      if (c.node.deg >= 4 && cam.scale > 0.5) return true
      return cam.scale > 1.35
    })
    .sort(
      (a, b) =>
        Number(b.forced) - Number(a.forced) ||
        Number(b.node.entityType === 'Namespace') - Number(a.node.entityType === 'Namespace') ||
        b.node.deg - a.node.deg
    )

  for (const c of candidates) {
    const sx = (c.node.x - cam.x) * cam.scale + width / 2
    const sy = (c.node.y - cam.y) * cam.scale + height / 2
    const rs = c.r * cam.scale
    const tw = ctx.measureText(c.node.label).width
    const ty = sy + rs + 4
    const box: Box = { x0: sx - tw / 2 - 4, y0: ty - 1, x1: sx + tw / 2 + 4, y1: ty + fontPx + 4 }
    if (overlaps(box, placed) && !c.forced) continue
    placed.push(box)

    ctx.globalAlpha = c.forced || c.node.entityType === 'Namespace' ? 1 : Math.max(0.35, Math.min(1, (cam.scale - 0.3) / 0.6))
    if (T.dark) {
      ctx.shadowColor = 'rgba(0,0,0,0.95)'
      ctx.shadowBlur = 3
      ctx.shadowOffsetY = 1
      ctx.fillStyle = c.forced ? '#ffffff' : 'rgba(224,226,232,0.92)'
      ctx.fillText(c.node.label, sx, ty)
      ctx.shadowBlur = 0
      ctx.shadowOffsetY = 0
    } else {
      ctx.lineJoin = 'round'
      ctx.lineWidth = 3.5
      ctx.strokeStyle = hexA(T.bg === 'white' ? '#ffffff' : T.bg, 0.95)
      ctx.strokeText(c.node.label, sx, ty)
      ctx.fillStyle = c.forced || c.node.entityType === 'Namespace' ? T.text : T.textSecondary
      ctx.fillText(c.node.label, sx, ty)
    }
  }

  // 4. 关系边语义标签（聚焦/搜索命中时标注 derived_from / overrides / inherited 等，屏幕坐标药丸）
  ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'
  ctx.textBaseline = 'middle'
  let edgeLabelCount = 0
  for (const item of activeLinkLabels) {
    if (edgeLabelCount >= 28) break
    const sx = item.x * cam.scale + width / 2
    const sy = item.y * cam.scale + height / 2
    if (sx < 30 || sx > width - 30 || sy < 20 || sy > height - 20) continue
    const tw = ctx.measureText(item.text).width
    const box: Box = { x0: sx - tw / 2 - 7, y0: sy - 9, x1: sx + tw / 2 + 7, y1: sy + 9 }
    if (overlaps(box, placed)) continue
    placed.push(box)
    ctx.globalAlpha = 1
    ctx.fillStyle = T.dark ? 'rgba(30,30,34,0.92)' : 'rgba(255,255,255,0.94)'
    ctx.fillRect(box.x0, box.y0, box.x1 - box.x0, box.y1 - box.y0)
    ctx.strokeStyle = hexA(item.color, 0.55)
    ctx.lineWidth = 1
    ctx.strokeRect(box.x0, box.y0, box.x1 - box.x0, box.y1 - box.y0)
    ctx.fillStyle = item.color
    ctx.fillText(item.text, sx, sy + 0.5)
    edgeLabelCount++
  }

  ctx.globalAlpha = 1
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
}
