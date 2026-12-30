// HTML 世界结构学习：静态读一个世界的单文件 HTML，抽出它的「世界结构」并落成档案。
// 不做语义猜测——只看代码里写得明明白白的东西：用什么引擎渲染、场景里有哪些命名对象、
// 自写着色器、主地面平面尺寸、UI 文案、用到了哪些浏览器能力。结果写 <world>/structure.json。
import fs from 'fs'
import path from 'path'
import { readJson, writeJson } from '../store/io'
import { readWorldHtml, worldsRoot } from './store'

export type WorldEngine = 'three' | 'babylon' | 'pixi' | 'phaser' | 'webgl' | 'canvas2d' | 'dom' | 'unknown'
export type WorldKind = '3d' | '2d' | 'dom'

export interface WorldGroundPlane {
  width: number
  height: number
  x: number
  y: number
  z: number
}

export interface WorldStructure {
  worldId: string
  title: string
  learnedAt: string
  bytes: number
  engine: WorldEngine
  kind: WorldKind
  /** 用到的能力（中文短标签） */
  features: string[]
  /** 场景里显式命名的对象（.name = '...'） */
  sceneObjects: string[]
  /** 自写着色器线索（customProgramCacheKey 与 SALTLINE_* 这类标记） */
  shaders: string[]
  /** void main( 出现次数（含内置着色器片段，粗略量级） */
  shaderEntries: number
  /** 水平地面平面（PlaneGeometry(...).rotateX(-PI/2)） */
  groundPlanes: WorldGroundPlane[]
  /** 页面可见文案：title + h1/h2 */
  uiText: string[]
  summary: string
}

const ENGINE_LABEL: Record<WorldEngine, string> = {
  three: 'three.js',
  babylon: 'Babylon.js',
  pixi: 'PixiJS',
  phaser: 'Phaser',
  webgl: '原生 WebGL',
  canvas2d: 'Canvas 2D',
  dom: 'DOM',
  unknown: '未知引擎',
}

const KIND_LABEL: Record<WorldKind, string> = {
  '3d': '3D 世界',
  '2d': '2D 世界',
  dom: '文档型页面',
}

function uniq(list: string[]): string[] {
  return [...new Set(list)]
}

function decodeEntities(s: string): string {
  return s
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&apos;/gi, "'")
    .replace(/&amp;/gi, '&')
}

function countOf(html: string, re: RegExp): number {
  return (html.match(re) || []).length
}

function detectEngine(html: string): WorldEngine {
  if (/WebGLRenderer|ShaderMaterial|BufferGeometry|MeshStandardMaterial|\bTHREE\./.test(html)) return 'three'
  if (/BABYLON\.|BABYLON\b/.test(html)) return 'babylon'
  if (/\bPIXI\./.test(html)) return 'pixi'
  if (/\bPhaser\./.test(html)) return 'phaser'
  if (/getContext\(\s*["']webgl2?["']|WebGL2?RenderingContext/.test(html)) return 'webgl'
  if (/getContext\(\s*["']2d["']/.test(html)) return 'canvas2d'
  if (/<canvas\b/i.test(html) || /<body\b/i.test(html)) return 'dom'
  return 'unknown'
}

function kindOf(engine: WorldEngine): WorldKind {
  if (engine === 'canvas2d') return '2d'
  if (engine === 'dom' || engine === 'unknown') return 'dom'
  return '3d'
}

/** 场景命名对象：.name = 'sea' 这类显式命名（丢掉模板前缀 decal_ 与 PMREM.cubeUv 这种内部名） */
export function extractSceneObjects(html: string): string[] {
  const out = uniq(
    [...html.matchAll(/\.name\s*=\s*["']([^"'\n]{1,48})["']/g)]
      .map((m) => m[1].trim())
      .filter((n) => n.length >= 2 && !n.endsWith('_') && !n.includes('.'))
  )
  return out.slice(0, 60)
}

/** 自写着色器线索：customProgramCacheKey 的名字 + 全大写下划线标记注释（SALTLINE_SKY 等） */
export function extractShaderHints(html: string): string[] {
  const keys = [...html.matchAll(/customProgramCacheKey\s*=\s*\(\s*\)\s*=>\s*["']([^"'\n]+)["']/g)].map((m) => m[1])
  const marks = [...html.matchAll(/\/\/\s*([A-Z][A-Z0-9]{2,}(?:_[A-Z0-9]+)+)\b/g)].map((m) => m[1])
  return uniq([...marks, ...keys]).slice(0, 40)
}

/** 水平地面平面：new XX(w, h, 1, 1).rotateX(-Math.PI / 2)[.translate(x, y, z)] */
export function extractGroundPlanes(html: string): WorldGroundPlane[] {
  const re =
    /new\s+[A-Za-z_$][\w$]*\s*\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*\d+\s*(?:,\s*\d+\s*)?\)\s*\.rotateX\(\s*-Math\.PI\s*\/\s*2\s*\)(?:\s*\.translate\(\s*([-\d.]+)\s*,\s*([-\d.]+)\s*,\s*([-\d.]+)\s*\))?/g
  const out: WorldGroundPlane[] = []
  for (const m of html.matchAll(re)) {
    const width = Number(m[1])
    const height = Number(m[2])
    if (!Number.isFinite(width) || !Number.isFinite(height)) continue
    out.push({
      width,
      height,
      x: Number(m[3] ?? 0),
      y: Number(m[4] ?? 0),
      z: Number(m[5] ?? 0),
    })
    if (out.length >= 8) break
  }
  return out
}

function extractUiText(html: string, title: string): string[] {
  const out: string[] = []
  if (title) out.push(title)
  for (const m of html.matchAll(/<h[12][^>]*>([\s\S]{1,120}?)<\/h[12]>/gi)) {
    const text = decodeEntities(m[1].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()
    if (text && text.length >= 2) out.push(text)
  }
  return uniq(out).slice(0, 12)
}

function buildFeatures(html: string, engine: WorldEngine, kind: WorldKind, shaderEntries: number): string[] {
  const features: string[] = []
  if (kind === '3d') features.push(`${ENGINE_LABEL[engine]} 3D 渲染`)
  else if (kind === '2d') features.push('Canvas 2D 渲染')
  if (/getContext\(\s*["']webgl2["']|WebGL2RenderingContext/.test(html)) features.push('WebGL2')
  if (shaderEntries > 0) features.push(`GLSL 着色器入口 ${shaderEntries}`)
  if (/InstancedMesh/.test(html)) features.push('实例化渲染')
  if (kind === '3d' && /getContext\(\s*["']2d["']/.test(html)) features.push('Canvas 程序化贴图')
  if (/requestPointerLock/.test(html)) features.push('指针锁定')
  if (/touchstart|pointerdown/.test(html)) features.push('触屏/指针输入')
  if (/AudioContext/.test(html)) features.push('Web Audio 音效')
  if (/localStorage/.test(html)) features.push('localStorage 存档')
  if (/planarReflection|Reflector|CubeCamera/.test(html)) features.push('实时反射')
  if (/EffectComposer|ShaderPass|RenderPass/.test(html)) features.push('后期处理')
  if (/data:(?:image|audio|video|font)\//.test(html)) features.push('内嵌 data URI 资源')
  return features
}

export function analyzeWorldHtml(html: string, title = ''): Omit<WorldStructure, 'worldId' | 'learnedAt'> {
  const engine = detectEngine(html)
  const kind = kindOf(engine)
  const sceneObjects = extractSceneObjects(html)
  const shaders = extractShaderHints(html)
  const shaderEntries = countOf(html, /void\s+main\s*\(/g)
  const groundPlanes = extractGroundPlanes(html)
  const uiText = extractUiText(html, title)
  const features = buildFeatures(html, engine, kind, shaderEntries)
  const bytes = Buffer.byteLength(html, 'utf-8')

  const parts: string[] = [`${ENGINE_LABEL[engine]} ${KIND_LABEL[kind]}`]
  if (features.length) parts.push(features.slice(0, 4).join('、'))
  if (sceneObjects.length) parts.push(`场景命名对象 ${sceneObjects.length} 个`)
  if (shaders.length) parts.push(`自写着色器线索 ${shaders.length} 个`)
  if (groundPlanes.length) {
    const g = groundPlanes[0]
    parts.push(`主地面 ${g.width}×${g.height} 位于 (${g.x}, ${g.y}, ${g.z})`)
  }
  const summary = parts.join('；')

  return { title, bytes, engine, kind, features, sceneObjects, shaders, shaderEntries, groundPlanes, uiText, summary }
}

export function structurePath(id: string): string {
  return path.join(worldsRoot(), id, 'structure.json')
}

export function hasWorldStructure(id: string): boolean {
  return !!id && fs.existsSync(structurePath(id))
}

export function getWorldStructure(id: string): WorldStructure | null {
  if (!hasWorldStructure(id)) return null
  const raw = readJson<WorldStructure | null>(structurePath(id), null)
  return raw && typeof raw === 'object' && raw.worldId === id ? raw : null
}

/** 学习一个世界的结构：读 HTML → 分析 → 写 structure.json；世界不存在返回 null */
export function learnWorldStructure(id: string): WorldStructure | null {
  const found = readWorldHtml(id)
  if (!found) return null
  const base = analyzeWorldHtml(found.html, found.world.title)
  const structure: WorldStructure = {
    worldId: id,
    learnedAt: new Date().toISOString(),
    ...base,
  }
  writeJson(structurePath(id), structure)
  return structure
}
