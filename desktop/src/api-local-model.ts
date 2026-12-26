// 本机模型部署 API：硬件探测、推荐清单、Ollama 一键部署。
import { request } from './api'

export interface LocalHardware {
  platform: string
  arch: string
  cpu: string
  logicalCores: number
  totalMemGb: number
  freeMemGb: number
  diskFreeGb: number
  gpu: {
    name: string
    vramGb: number
    freeVramGb: number
    driver: string
    computeCap: string
  } | null
  cudaVersion: string | null
}

export interface LocalModelOption {
  tag: string
  label: string
  purpose: 'chat' | 'vision' | 'embed'
  sizeGb: number
  fitsVram: boolean
  needsOffload: boolean
  recommended: boolean
  reason: string
  context: string
  hfRepo?: string
  hfFile?: string
}

export interface LocalRuntimeStatus {
  installed: boolean
  binary: string | null
  running: boolean
  endpoint: string
  managedPid: number | null
  models: string[]
}

export interface LocalProbeResult {
  ok: boolean
  hardware?: LocalHardware
  models?: LocalModelOption[]
  runtime?: LocalRuntimeStatus
  installCommand?: string
  error?: string
}

export interface LocalDeployResult {
  ok: boolean
  tag: string
  endpoint: string
  apiModel: string
  error?: string
  log?: string
}

export function fetchLocalProbe(): Promise<LocalProbeResult> {
  return request('GET', '/api/local-model/probe')
}

export function deployLocalModel(tag: string): Promise<LocalDeployResult> {
  return request('POST', '/api/local-model/deploy', { body: { model: tag } })
}

export function stopLocalRuntime(): Promise<{ ok: boolean; error?: string }> {
  return request('POST', '/api/local-model/stop')
}

export interface PortableRuntimeStatus {
  installed: boolean
  root: string
  serverBinary: string | null
  models: string[]
  mmproj: string[]
  running: boolean
  activeModel: string | null
  managedPid: number | null
}

export function fetchPortableProbe(): Promise<{ ok: boolean; runtime?: PortableRuntimeStatus }> {
  return request('GET', '/api/portable-model/probe')
}

export function startPortableServer(opts: {
  model?: string
  mmproj?: string
  context?: number
}): Promise<{ ok: boolean; endpoint: string; model: string; error?: string }> {
  return request('POST', '/api/portable-model/start', { body: opts })
}

export function stopPortableServer(): Promise<{ ok: boolean; error?: string }> {
  return request('POST', '/api/portable-model/stop')
}
