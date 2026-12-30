// HTML 世界 API：单文件 HTML 的收藏、读取、重命名、删除（/api/worlds/*）
import { request } from './api'

export interface HtmlWorld {
  id: string
  title: string
  bytes: number
  addedAt: string
  updatedAt: string
  source?: string
  /** 是否已学过世界结构（存在 structure.json） */
  learned?: boolean
}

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
  engine: string
  kind: '3d' | '2d' | 'dom'
  features: string[]
  sceneObjects: string[]
  shaders: string[]
  shaderEntries: number
  groundPlanes: WorldGroundPlane[]
  uiText: string[]
  summary: string
}

export interface WorldListResult {
  ok: boolean
  worlds: HtmlWorld[]
  dir: string
}

export async function fetchWorlds(): Promise<WorldListResult> {
  const r = await request<WorldListResult>('GET', '/api/worlds/list')
  return { ok: !!r.ok, worlds: Array.isArray(r.worlds) ? r.worlds : [], dir: r.dir || '' }
}

export async function importWorldHtml(
  html: string,
  opts: { title?: string; source?: string } = {}
): Promise<{ ok: boolean; world?: HtmlWorld; error?: string }> {
  return request<{ ok: boolean; world?: HtmlWorld; error?: string }>('POST', '/api/worlds/import', {
    body: { html, title: opts.title, source: opts.source },
  })
}

export async function importWorldPath(
  filePath: string,
  title?: string
): Promise<{ ok: boolean; world?: HtmlWorld; error?: string }> {
  return request<{ ok: boolean; world?: HtmlWorld; error?: string }>('POST', '/api/worlds/import', {
    body: { path: filePath, title },
  })
}

export async function fetchWorldHtml(
  id: string
): Promise<{ ok: boolean; world?: HtmlWorld; html?: string; error?: string }> {
  return request<{ ok: boolean; world?: HtmlWorld; html?: string; error?: string }>(
    'GET',
    '/api/worlds/read',
    { query: { id } }
  )
}

export async function renameWorldApi(
  id: string,
  title: string
): Promise<{ ok: boolean; world?: HtmlWorld; error?: string }> {
  return request<{ ok: boolean; world?: HtmlWorld; error?: string }>('POST', '/api/worlds/rename', {
    body: { id, title },
  })
}

export async function deleteWorldApi(id: string): Promise<{ ok: boolean; error?: string }> {
  return request<{ ok: boolean; error?: string }>('POST', '/api/worlds/delete', {
    body: { id },
  })
}

/** 学习一个世界的结构：静态分析 HTML 并落成 structure.json */
export async function learnWorldApi(
  id: string
): Promise<{ ok: boolean; structure?: WorldStructure; error?: string }> {
  return request<{ ok: boolean; structure?: WorldStructure; error?: string }>(
    'POST',
    '/api/worlds/learn',
    { body: { id } }
  )
}

export async function fetchWorldStructure(
  id: string
): Promise<{ ok: boolean; structure?: WorldStructure | null; error?: string }> {
  return request<{ ok: boolean; structure?: WorldStructure | null; error?: string }>(
    'GET',
    '/api/worlds/structure',
    { query: { id } }
  )
}
