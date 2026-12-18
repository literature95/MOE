// 鏈湴妯″瀷璺敱 / 鏁呴殰杞Щ / 妯″瀷鑱氬悎锛堝弬鑰?CC Switch锛?// 鏆撮湶 OpenAI Chat Completions 鍏煎鐨勬湰鍦扮鐐癸紙浠呯洃鍚?127.0.0.1锛夛細
//   GET  /v1/models
//   POST /v1/chat/completions
// 閰嶇疆瀛?~/.moe-agent/routing.json锛圡OE_ROUTING_PATH 鍙鐩栵紝娴嬭瘯鐢級銆?// 涓婃父鐪熷疄鐨?provider/base_url/api_key 鏉ヨ嚜 ~/.moe-agent/config.json 鐨?models 鏉＄洰銆?import crypto from 'crypto'
import http from 'http'
import os from 'os'
import path from 'path'
import type { IncomingMessage, ServerResponse } from 'http'
import { getLLM } from '../models/llm'
import type { LLMMessage, LLMUsage, ToolCall } from '../models/llm'
import type { ToolDef } from '../types'
import { getProviderInfo } from '../models/providers'
import { recordUsage } from '../models/usage'
import { loadConfig } from '../store/config'
import { readJson, writeJson } from '../store/io'

export interface RouteTarget {
  entryId: string
  model: string
  label?: string
}

export interface RouteRule {
  /** 瀵瑰鏆撮湶鐨勬ā鍨嬪悕 / 璺敱鍒悕 */
  id: string
  failover: boolean
  /** 鍏ㄩ槦鍒楅兘澶辫触鍚庨澶栭噸璺戦槦鍒楃殑杞暟锛?-5锛?*/
  retries: number
  /** 鍗曟涓婃父灏濊瘯鐨勯涓簨浠惰秴鏃讹紙姣锛?*/
  timeoutMs: number
  targets: RouteTarget[]
}

export interface CircuitConfig {
  failureThreshold: number
  resetTimeoutMs: number
  successThreshold: number
}

export interface RoutingConfig {
  enabled: boolean
  port: number
  /** 鎶婃墍鏈夊凡閰嶇疆妯″瀷锛坈onfig.models锛夎仛鍚堣繘 /v1/models */
  aggregate: boolean
  routes: RouteRule[]
  circuit: CircuitConfig
}

export const DEFAULT_ROUTING_CONFIG: RoutingConfig = {
  enabled: false,
  port: 8721,
  aggregate: true,
  routes: [],
  circuit: { failureThreshold: 3, resetTimeoutMs: 60000, successThreshold: 2 },
}

export interface CatalogModel {
  id: string
  provider: string
  entryId: string
  model: string
  label?: string
  source: 'aggregate' | 'route'
}

export interface TargetHealth {
  key: string
  state: 'closed' | 'open' | 'half_open'
  failures: number
  successes: number
  openedAt?: number
  lastError?: string
  updatedAt: string
}

export interface RoutingEvent {
  at: string
  model: string
  action: 'failover' | 'error' | 'skip'
  target?: string
  error?: string
}

export interface RoutingSnapshot {
  config: RoutingConfig
  status: { running: boolean; port: number; baseUrl: string; error?: string }
  models: CatalogModel[]
  health: TargetHealth[]
  events: RoutingEvent[]
}

interface ConfiguredEntry {
  id: string
  provider?: string
  baseUrl?: string
  base_url?: string
  apiKey?: string
  api_key?: string
  model?: string
  models?: unknown
  label?: string
  [key: string]: unknown
}

interface ResolvedTarget {
  key: string
  entryId: string
  provider: string
  base_url: string
  api_key: string
  model: string
}

interface RequestSpec {
  model: string
  targets: RouteTarget[]
  failover: boolean
  retries: number
  timeoutMs: number
}

function clampInt(v: unknown, min: number, max: number, fallback: number): number {
  const n = Number(v)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

export function normalizeRoutingConfig(raw: unknown): RoutingConfig {
  const rec =
    raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  const circuitRaw =
    rec.circuit && typeof rec.circuit === 'object' && !Array.isArray(rec.circuit)
      ? (rec.circuit as Record<string, unknown>)
      : {}
  const routesRaw = Array.isArray(rec.routes) ? rec.routes : []
  const used = new Set<string>()
  const routes: RouteRule[] = []
  for (const r of routesRaw) {
    if (!r || typeof r !== 'object' || Array.isArray(r)) continue
    const rr = r as Record<string, unknown>
    const id = String(rr.id || '')
      .trim()
      .slice(0, 120)
    if (!id || used.has(id)) continue
    used.add(id)
    const targetsRaw = Array.isArray(rr.targets) ? rr.targets : []
    const targets: RouteTarget[] = []
    for (const t of targetsRaw) {
      if (!t || typeof t !== 'object' || Array.isArray(t)) continue
      const tt = t as Record<string, unknown>
      const entryId = String(tt.entryId || '').trim()
      const model = String(tt.model || '').trim()
      if (!entryId || !model) continue
      const label =
        typeof tt.label === 'string' && tt.label.trim() ? tt.label.trim().slice(0, 80) : undefined
      targets.push(label ? { entryId, model, label } : { entryId, model })
      if (targets.length >= 20) break
    }
    routes.push({
      id,
      failover: rr.failover !== false,
      retries: clampInt(rr.retries, 0, 5, 0),
      timeoutMs: clampInt(rr.timeoutMs, 1000, 300000, 60000),
      targets,
    })
    if (routes.length >= 50) break
  }
  return {
    enabled: rec.enabled === true,
    port: clampInt(rec.port, 1024, 65535, DEFAULT_ROUTING_CONFIG.port),
    aggregate: rec.aggregate !== false,
    routes,
    circuit: {
      failureThreshold: clampInt(
        circuitRaw.failureThreshold,
        1,
        20,
        DEFAULT_ROUTING_CONFIG.circuit.failureThreshold
      ),
      resetTimeoutMs: clampInt(
        circuitRaw.resetTimeoutMs,
        1000,
        3600000,
        DEFAULT_ROUTING_CONFIG.circuit.resetTimeoutMs
      ),
      successThreshold: clampInt(
        circuitRaw.successThreshold,
        1,
        10,
        DEFAULT_ROUTING_CONFIG.circuit.successThreshold
      ),
    },
  }
}

function routingConfigPath(): string {
  return process.env.MOE_ROUTING_PATH || path.join(os.homedir(), '.moe-agent', 'routing.json')
}

export function loadRoutingConfig(): RoutingConfig {
  return normalizeRoutingConfig(readJson<unknown>(routingConfigPath(), {}))
}

export function getRoutingConfig(): RoutingConfig {
  return loadRoutingConfig()
}

export async function updateRoutingConfig(raw: unknown): Promise<RoutingConfig> {
  const cfg = normalizeRoutingConfig(raw)
  writeJson(routingConfigPath(), cfg)
  await applyRoutingConfig(cfg)
  return cfg
}

// ===== 宸查厤缃ā鍨嬶紙鏉ヨ嚜 config.models锛?====

function configuredEntries(): ConfiguredEntry[] {
  const cfg = loadConfig() as { models?: unknown }
  if (!Array.isArray(cfg.models)) return []
  const out: ConfiguredEntry[] = []
  for (const m of cfg.models) {
    if (!m || typeof m !== 'object' || Array.isArray(m)) continue
    const rec = m as Record<string, unknown>
    if (typeof rec.id !== 'string' || !rec.id) continue
    out.push(rec as ConfiguredEntry)
  }
  return out
}

function entryModels(entry: ConfiguredEntry): string[] {
  const out: string[] = []
  if (Array.isArray(entry.models)) {
    for (const m of entry.models) {
      if (typeof m === 'string' && m.trim()) out.push(m.trim())
    }
  }
  if (typeof entry.model === 'string' && entry.model.trim()) out.push(entry.model.trim())
  return [...new Set(out)]
}

/** 鑱氬悎鍚屼竴妯″瀷鐩綍锛氭樉寮忚矾鐢变紭鍏堬紝鍏跺悗鏄潵鑷?config.models 鐨?provider/model銆?*/
export function buildCatalog(): CatalogModel[] {
  const cfg = loadRoutingConfig()
  const used = new Set<string>()
  const out: CatalogModel[] = []
  for (const r of cfg.routes) {
    if (!r.id || used.has(r.id)) continue
    used.add(r.id)
    out.push({
      id: r.id,
      provider: 'moe-router',
      entryId: '',
      model: r.id,
      label: 'MOE Router',
      source: 'route',
    })
  }
  if (!cfg.aggregate) return out
  for (const entry of configuredEntries()) {
    const provider = String(entry.provider || 'openai')
    const label = typeof entry.label === 'string' ? entry.label : provider
    for (const model of entryModels(entry)) {
      let id = `${provider}/${model}`
      if (used.has(id)) id = `${provider}/${model}@${entry.id}`
      let n = 2
      const base = id
      while (used.has(id)) id = `${base}#${n++}`
      used.add(id)
      out.push({ id, provider, entryId: entry.id, model, label, source: 'aggregate' })
    }
  }
  return out
}

function resolveRequest(modelId: string): RequestSpec | null {
  const cfg = loadRoutingConfig()
  const route = cfg.routes.find((r) => r.id === modelId)
  if (route) {
    const targets = route.failover ? route.targets : route.targets.slice(0, 1)
    return {
      model: modelId,
      targets,
      failover: route.failover,
      retries: route.failover ? route.retries : 0,
      timeoutMs: route.timeoutMs,
    }
  }
  if (!cfg.aggregate) return null
  const catalog = buildCatalog()
  const found = catalog.find((m) => m.id === modelId && m.source === 'aggregate')
  if (!found) return null
  return {
    model: modelId,
    targets: [{ entryId: found.entryId, model: found.model }],
    failover: false,
    retries: 0,
    timeoutMs: 60000,
  }
}

function resolveTarget(target: RouteTarget): ResolvedTarget | null {
  const entry = configuredEntries().find((e) => e.id === target.entryId)
  if (!entry) return null
  const provider = String(entry.provider || 'openai')
  const info = getProviderInfo(provider)
  const baseUrl = String(entry.baseUrl || entry.base_url || info?.base_url || '')
  const apiKey = String(entry.apiKey || entry.api_key || '')
  return {
    key: `${entry.id}::${target.model}`,
    entryId: entry.id,
    provider,
    base_url: baseUrl,
    api_key: apiKey,
    model: target.model,
  }
}

// ===== 鐔旀柇鍣ㄤ笌浜嬩欢 =====

const healthMap = new Map<string, TargetHealth>()
const events: RoutingEvent[] = []

function nowIso(): string {
  return new Date().toISOString()
}

function getHealth(key: string): TargetHealth {
  let h = healthMap.get(key)
  if (!h) {
    h = { key, state: 'closed', failures: 0, successes: 0, updatedAt: nowIso() }
    healthMap.set(key, h)
  }
  return h
}

function canAttempt(key: string, circuit: CircuitConfig): boolean {
  const h = getHealth(key)
  if (h.state === 'open') {
    if (Date.now() - (h.openedAt || 0) >= circuit.resetTimeoutMs) {
      h.state = 'half_open'
      h.successes = 0
      h.updatedAt = nowIso()
      return true
    }
    return false
  }
  return true
}

function recordSuccess(key: string, circuit: CircuitConfig): void {
  const h = getHealth(key)
  h.failures = 0
  h.lastError = undefined
  if (h.state === 'half_open') {
    h.successes += 1
    if (h.successes >= circuit.successThreshold) {
      h.state = 'closed'
      h.successes = 0
      h.openedAt = undefined
    }
  } else {
    h.state = 'closed'
    h.successes = 0
  }
  h.updatedAt = nowIso()
}

function recordFailure(key: string, circuit: CircuitConfig, error: string): void {
  const h = getHealth(key)
  h.failures += 1
  h.lastError = error
  if (h.state === 'half_open') {
    h.state = 'open'
    h.openedAt = Date.now()
    h.successes = 0
  } else if (h.state === 'closed' && h.failures >= circuit.failureThreshold) {
    h.state = 'open'
    h.openedAt = Date.now()
  }
  h.updatedAt = nowIso()
}

function pushEvent(ev: Omit<RoutingEvent, 'at'>): void {
  events.push({ at: nowIso(), ...ev })
  if (events.length > 100) events.splice(0, events.length - 100)
}

export function resetRoutingHealth(): void {
  healthMap.clear()
  events.length = 0
}

export function isRetryableError(status?: number): boolean {
  // 缃戠粶閿欒锛堟棤 status锛変笌甯歌涓婃父/闄愭祦/閴存潈/绔偣閿欒鍙晠闅滆浆绉伙紱400/422 澶氫负璇锋眰鏈韩闂
  if (status === undefined) return true
  return status === 401 || status === 403 || status === 404 || status === 408 || status === 409 || status === 425 || status === 429 || status >= 500
}

// ===== 璇锋眰鏍煎紡杞崲 =====

function toLLMMessages(rawMessages: unknown[]): LLMMessage[] {
  const out: LLMMessage[] = []
  for (const raw of rawMessages) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const rec = raw as Record<string, unknown>
    const role = String(rec.role || 'user')
    const msg: LLMMessage = { role }
    const content = rec.content
    if (typeof content === 'string') {
      msg.content = content
    } else if (Array.isArray(content)) {
      const texts: string[] = []
      const images: string[] = []
      for (const part of content) {
        if (typeof part === 'string') {
          texts.push(part)
          continue
        }
        if (!part || typeof part !== 'object' || Array.isArray(part)) continue
        const p = part as Record<string, unknown>
        if (p.type === 'text' && typeof p.text === 'string') texts.push(p.text)
        else if (p.type === 'image_url') {
          const iu = p.image_url
          const url = typeof iu === 'string' ? iu : iu && typeof iu === 'object' ? (iu as Record<string, unknown>).url : undefined
          if (typeof url === 'string' && url) images.push(url)
        }
      }
      msg.content = texts.join('\n')
      if (images.length) msg.images = images
    } else if (content !== undefined && content !== null) {
      msg.content = String(content)
    }
    if (Array.isArray(rec.tool_calls)) msg.tool_calls = rec.tool_calls as LLMMessage['tool_calls']
    if (typeof rec.tool_call_id === 'string') msg.tool_call_id = rec.tool_call_id
    if (typeof rec.name === 'string') msg.name = rec.name
    out.push(msg)
  }
  return out
}

function toToolDefs(rawTools: unknown): ToolDef[] {
  if (!Array.isArray(rawTools)) return []
  const out: ToolDef[] = []
  for (const raw of rawTools) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const rec = raw as Record<string, unknown>
    const fn =
      rec.function && typeof rec.function === 'object' && !Array.isArray(rec.function)
        ? (rec.function as Record<string, unknown>)
        : rec
    const name = String(fn.name || '').trim()
    if (!name) continue
    const parameters =
      fn.parameters && typeof fn.parameters === 'object' && !Array.isArray(fn.parameters)
        ? (fn.parameters as Record<string, unknown>)
        : {}
    out.push({
      name,
      description: String(fn.description || ''),
      parameters,
      invoke: async () => '',
    })
  }
  return out
}

function openAIUsage(u?: LLMUsage): Record<string, number> | undefined {
  if (!u) return undefined
  const prompt = u.promptTokens || 0
  const completion = u.completionTokens || 0
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion }
}

function sendJson(res: ServerResponse, status: number, data: unknown): void {
  if (res.headersSent) return
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(data))
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = ''
    let size = 0
    const timer = setTimeout(() => {
      req.destroy(new Error('request body timeout'))
      reject(new Error('request body timeout'))
    }, 60000)
    req.on('data', (chunk: Buffer | string) => {
      const s = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      size += Buffer.byteLength(s)
      if (size > 20 * 1024 * 1024) {
        clearTimeout(timer)
        req.destroy(new Error('request body too large'))
        reject(new Error('request body too large'))
        return
      }
      body += s
    })
    req.on('end', () => {
      clearTimeout(timer)
      resolve(body)
    })
    req.on('error', (e) => {
      clearTimeout(timer)
      reject(e)
    })
  })
}

// ===== 缃戝叧 HTTP 鏈嶅姟 =====

let server: http.Server | null = null
let boundPort = 0
let gatewayError = ''
let applyChain: Promise<void> = Promise.resolve()

export function getGatewayStatus(): RoutingSnapshot['status'] {
  const cfg = loadRoutingConfig()
  const port = server && boundPort ? boundPort : cfg.port
  return {
    running: !!server,
    port,
    baseUrl: `http://127.0.0.1:${port}/v1`,
    ...(gatewayError ? { error: gatewayError } : {}),
  }
}

export function getRoutingSnapshot(): RoutingSnapshot {
  const config = loadRoutingConfig()
  return {
    config,
    status: getGatewayStatus(),
    models: buildCatalog(),
    health: [...healthMap.values()].map((h) => ({ ...h })),
    events: events.slice(-30),
  }
}

async function applyNow(cfg: RoutingConfig): Promise<void> {
  if (server) {
    const old = server
    server = null
    await new Promise<void>((resolve) => {
      try {
        old.close(() => resolve())
      } catch {
        resolve()
      }
    })
    boundPort = 0
  }
  gatewayError = ''
  if (!cfg.enabled) return
  const srv = http.createServer((req, res) => {
    handleGatewayRequest(req, res).catch((e) => {
      console.warn('[routing] request error:', (e as Error).message)
      if (!res.headersSent) sendJson(res, 500, { error: { message: String((e as Error).message || e) } })
      else if (!res.writableEnded) res.end()
    })
  })
  await new Promise<void>((resolve) => {
    const onError = (err: Error): void => {
      gatewayError = err.message
      console.warn('[routing] gateway listen error:', err.message)
      try {
        srv.close()
      } catch {
        /* ignore */
      }
      resolve()
    }
    srv.once('error', onError)
    srv.listen(cfg.port, '127.0.0.1', () => {
      srv.removeListener('error', onError)
      srv.on('error', (err: Error) => {
        gatewayError = err.message
        console.warn('[routing] gateway error:', err.message)
      })
      server = srv
      const address = srv.address()
      boundPort = typeof address === 'object' && address ? address.port : cfg.port
      console.log(`[routing] gateway listening on http://127.0.0.1:${boundPort}/v1`)
      resolve()
    })
  })
}

export function applyRoutingConfig(cfg?: RoutingConfig): Promise<void> {
  const target = cfg || loadRoutingConfig()
  applyChain = applyChain
    .then(() => applyNow(target))
    .catch((e) => {
      gatewayError = (e as Error).message
      console.warn('[routing] apply failed:', gatewayError)
    })
  return applyChain
}

export function startRoutingGateway(): void {
  const cfg = loadRoutingConfig()
  if (cfg.enabled) void applyRoutingConfig(cfg)
}

type GatewayProtocol = 'openai' | 'anthropic'

function sendProtocolError(
  res: ServerResponse,
  status: number,
  message: string,
  protocol: GatewayProtocol,
  type = 'invalid_request_error'
): void {
  if (protocol === 'anthropic') {
    sendJson(res, status, { type: 'error', error: { type, message } })
  } else {
    sendJson(res, status, { error: { message, type } })
  }
}

function writeStreamError(res: ServerResponse, message: string, protocol: GatewayProtocol = 'openai'): void {
  if (res.writableEnded || res.destroyed) return
  try {
    if (protocol === 'anthropic') {
      res.write(
        `event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'api_error', message } })}\n\n`
      )
    } else {
      res.write(`data: ${JSON.stringify({ error: { message, type: 'upstream_error' } })}\n\n`)
    }
    res.end()
  } catch {
    /* ignore */
  }
}

interface UpstreamRequest {
  model: string
  publicModel: string
  messages: LLMMessage[]
  tools: ToolDef[]
  temperature: number
  maxTokens?: number
}

function buildLLM(resolved: ResolvedTarget, params: UpstreamRequest): ReturnType<typeof getLLM> {
  return getLLM({
    provider: resolved.provider,
    base_url: resolved.base_url,
    api_key: resolved.api_key,
    model: resolved.model,
    temperature: params.temperature,
    max_tokens: params.maxTokens,
  })
}

async function attemptNonStream(
  resolved: ResolvedTarget,
  params: UpstreamRequest,
  timeoutMs: number,
  clientSignal: AbortSignal,
  circuit: CircuitConfig
): Promise<
  | { ok: true; content: string; toolCalls: ToolCall[]; stopReason: string; usage?: LLMUsage }
  | { ok: false; error: string; status?: number; aborted?: boolean }
> {
  const controller = new AbortController()
  const onAbort = (): void => controller.abort()
  if (clientSignal.aborted) controller.abort()
  else clientSignal.addEventListener('abort', onAbort, { once: true })
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  try {
    const llm = buildLLM(resolved, params)
    let content = ''
    let toolCalls: ToolCall[] = []
    let stopReason = 'stop'
    let usage: LLMUsage | undefined
    let completeSeen = false
    for await (const ev of llm.astream(
      params.messages,
      params.tools.length ? params.tools : undefined,
      controller.signal
    )) {
      clearTimeout(timer)
      if (ev.type === 'token') content += ev.content
      else if (ev.type === 'complete') {
        completeSeen = true
        content = ev.content || content
        toolCalls = ev.tool_calls || []
        stopReason = ev.stopReason
        usage = ev.usage
      }
    }
    if (!completeSeen) throw new Error('upstream ended without completion')
    recordSuccess(resolved.key, circuit)
    return { ok: true, content, toolCalls, stopReason, usage }
  } catch (e) {
    const err = e as Error & { status?: number }
    if (clientSignal.aborted && !timedOut) return { ok: false, error: 'client aborted', aborted: true }
    const message = timedOut ? `upstream timeout after ${timeoutMs}ms` : String(err.message || e)
    recordFailure(resolved.key, circuit, message)
    return { ok: false, error: message, status: err.status }
  } finally {
    clearTimeout(timer)
    clientSignal.removeEventListener('abort', onAbort)
  }
}

async function attemptStream(
  res: ServerResponse,
  resolved: ResolvedTarget,
  params: UpstreamRequest,
  timeoutMs: number,
  clientSignal: AbortSignal,
  circuit: CircuitConfig,
  protocol: GatewayProtocol
): Promise<{ ok: boolean; committed: boolean; error?: string; status?: number; aborted?: boolean }> {
  const controller = new AbortController()
  const onAbort = (): void => controller.abort()
  if (clientSignal.aborted) controller.abort()
  else clientSignal.addEventListener('abort', onAbort, { once: true })
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  const isAnthropic = protocol === 'anthropic'
  const id = isAnthropic
    ? `msg_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`
    : `chatcmpl-${crypto.randomUUID().replace(/-/g, '')}`
  const created = Math.floor(Date.now() / 1000)
  let committed = false
  let textBlockUsed = false
  let textBlockOpen = false
  const writeChunk = (delta: Record<string, unknown>, finishReason: string | null = null): void => {
    if (res.writableEnded || res.destroyed) return
    res.write(
      `data: ${JSON.stringify({
        id,
        object: 'chat.completion.chunk',
        created,
        model: params.publicModel,
        choices: [{ index: 0, delta, finish_reason: finishReason }],
      })}\n\n`
    )
  }
  const writeSse = (event: string, data: Record<string, unknown>): void => {
    if (res.writableEnded || res.destroyed) return
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
  }
  const openTextBlock = (): void => {
    writeSse('content_block_start', {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'text', text: '' },
    })
    textBlockUsed = true
    textBlockOpen = true
  }
  try {
    const llm = buildLLM(resolved, params)
    let completeSeen = false
    for await (const ev of llm.astream(
      params.messages,
      params.tools.length ? params.tools : undefined,
      controller.signal
    )) {
      clearTimeout(timer)
      if (!committed) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        })
        res.flushHeaders()
        res.socket?.setNoDelay(true)
        committed = true
        if (isAnthropic) {
          writeSse('message_start', {
            type: 'message_start',
            message: {
              id,
              type: 'message',
              role: 'assistant',
              model: params.publicModel,
              content: [],
              stop_reason: null,
              stop_sequence: null,
              usage: { input_tokens: 0, output_tokens: 0 },
            },
          })
        }
      }
      if (ev.type === 'token') {
        if (isAnthropic) {
          if (!textBlockOpen) openTextBlock()
          writeSse('content_block_delta', {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: ev.content },
          })
        } else {
          writeChunk({ content: ev.content })
        }
      } else if (ev.type === 'complete') {
        completeSeen = true
        const tcs = ev.tool_calls || []
        if (isAnthropic) {
          if (ev.content && !textBlockUsed) {
            openTextBlock()
            writeSse('content_block_delta', {
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'text_delta', text: ev.content },
            })
          }
          if (textBlockOpen) {
            writeSse('content_block_stop', { type: 'content_block_stop', index: 0 })
            textBlockOpen = false
          }
          let nextIndex = textBlockUsed ? 1 : 0
          tcs.forEach((tc) => {
            const blockIndex = nextIndex++
            writeSse('content_block_start', {
              type: 'content_block_start',
              index: blockIndex,
              content_block: {
                type: 'tool_use',
                id: tc.id || `toolu_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`,
                name: tc.name,
                input: {},
              },
            })
            writeSse('content_block_delta', {
              type: 'content_block_delta',
              index: blockIndex,
              delta: { type: 'input_json_delta', partial_json: JSON.stringify(tc.args || {}) },
            })
            writeSse('content_block_stop', { type: 'content_block_stop', index: blockIndex })
          })
          const stopReason = tcs.length
            ? 'tool_use'
            : ev.stopReason === 'length'
              ? 'max_tokens'
              : 'end_turn'
          writeSse('message_delta', {
            type: 'message_delta',
            delta: { stop_reason: stopReason, stop_sequence: null },
            usage: { output_tokens: ev.usage?.completionTokens || 0 },
          })
          writeSse('message_stop', { type: 'message_stop' })
          if (!res.writableEnded) res.end()
        } else {
          tcs.forEach((tc, index) => {
            writeChunk({
              tool_calls: [
                {
                  index,
                  id: tc.id || `call_${index}_${crypto.randomUUID().slice(0, 8)}`,
                  type: 'function',
                  function: { name: tc.name, arguments: JSON.stringify(tc.args || {}) },
                },
              ],
            })
          })
          const finish = tcs.length
            ? 'tool_calls'
            : ev.stopReason === 'length'
              ? 'length'
              : 'stop'
          writeChunk({}, finish)
          if (!res.writableEnded) {
            res.write('data: [DONE]\n\n')
            res.end()
          }
        }
        recordUsage(
          resolved.model,
          resolved.provider,
          (ev.usage?.promptTokens || 0) + (ev.usage?.completionTokens || 0),
          ev.usage?.promptTokens || 0,
          ev.usage?.completionTokens || 0
        )
        recordSuccess(resolved.key, circuit)
        return { ok: true, committed }
      }
    }
    if (!completeSeen) throw new Error('upstream ended without completion')
    return { ok: true, committed }
  } catch (e) {
    const err = e as Error & { status?: number }
    if (clientSignal.aborted && !timedOut) {
      if (committed && !res.writableEnded) res.end()
      return { ok: false, committed, error: 'client aborted', aborted: true }
    }
    const message = timedOut ? `upstream timeout after ${timeoutMs}ms` : String(err.message || e)
    recordFailure(resolved.key, circuit, message)
    if (committed) writeStreamError(res, message, protocol)
    return { ok: false, committed, error: message, status: err.status }
  } finally {
    clearTimeout(timer)
    clientSignal.removeEventListener('abort', onAbort)
  }
}

function contentToText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return content == null ? '' : String(content)
  const parts: string[] = []
  for (const block of content) {
    if (typeof block === 'string') parts.push(block)
    else if (block && typeof block === 'object' && !Array.isArray(block)) {
      const b = block as Record<string, unknown>
      if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text)
    }
  }
  return parts.join('\n')
}

function toAnthropicLLMMessages(body: Record<string, unknown>): LLMMessage[] {
  const out: LLMMessage[] = []
  const system = contentToText(body.system)
  if (system) out.push({ role: 'system', content: system })
  const rawMessages = Array.isArray(body.messages) ? body.messages : []
  for (const raw of rawMessages) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const m = raw as Record<string, unknown>
    const role = m.role === 'assistant' ? 'assistant' : 'user'
    const content = m.content
    if (typeof content === 'string') {
      out.push({ role, content })
      continue
    }
    if (!Array.isArray(content)) {
      out.push({ role, content: content == null ? '' : String(content) })
      continue
    }
    if (role === 'assistant') {
      const texts: string[] = []
      const toolCalls: NonNullable<LLMMessage['tool_calls']> = []
      for (const block of content) {
        if (typeof block === 'string') {
          texts.push(block)
          continue
        }
        if (!block || typeof block !== 'object' || Array.isArray(block)) continue
        const b = block as Record<string, unknown>
        if (b.type === 'text' && typeof b.text === 'string') texts.push(b.text)
        else if (b.type === 'tool_use') {
          toolCalls.push({
            id: String(b.id || `call_${crypto.randomUUID().slice(0, 8)}`),
            type: 'function',
            function: { name: String(b.name || ''), arguments: JSON.stringify(b.input ?? {}) },
          })
        }
      }
      const msg: LLMMessage = { role: 'assistant', content: texts.join('') }
      if (toolCalls.length) msg.tool_calls = toolCalls
      out.push(msg)
      continue
    }
    // user blocks: tool_result 鈫?鍚勮嚜涓€鏉?tool 娑堟伅锛泃ext/image 鈫?user 娑堟伅
    const texts: string[] = []
    const images: string[] = []
    const toolMessages: LLMMessage[] = []
    for (const block of content) {
      if (typeof block === 'string') {
        texts.push(block)
        continue
      }
      if (!block || typeof block !== 'object' || Array.isArray(block)) continue
      const b = block as Record<string, unknown>
      if (b.type === 'text' && typeof b.text === 'string') texts.push(b.text)
      else if (b.type === 'image') {
        const source =
          b.source && typeof b.source === 'object' ? (b.source as Record<string, unknown>) : null
        if (source?.type === 'base64' && typeof source.data === 'string') {
          images.push(`data:${String(source.media_type || 'image/png')};base64,${source.data}`)
        } else if (source?.type === 'url' && typeof source.url === 'string') images.push(source.url)
      } else if (b.type === 'tool_result') {
        toolMessages.push({
          role: 'tool',
          tool_call_id: String(b.tool_use_id || ''),
          content: contentToText(b.content),
        })
      }
    }
    out.push(...toolMessages)
    if (texts.length || images.length) {
      const msg: LLMMessage = { role: 'user', content: texts.join('\n') }
      if (images.length) msg.images = images
      out.push(msg)
    }
  }
  return out
}

function toAnthropicToolDefs(rawTools: unknown): ToolDef[] {
  if (!Array.isArray(rawTools)) return []
  const out: ToolDef[] = []
  for (const raw of rawTools) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const rec = raw as Record<string, unknown>
    const name = String(rec.name || '').trim()
    if (!name) continue
    const schemaRaw = rec.input_schema ?? rec.parameters
    const parameters =
      schemaRaw && typeof schemaRaw === 'object' && !Array.isArray(schemaRaw)
        ? (schemaRaw as Record<string, unknown>)
        : {}
    out.push({ name, description: String(rec.description || ''), parameters, invoke: async () => '' })
  }
  return out
}

function formatAnthropicMessage(
  modelId: string,
  result: { content: string; toolCalls: ToolCall[]; stopReason: string; usage?: LLMUsage }
): Record<string, unknown> {
  const content: Array<Record<string, unknown>> = []
  if (result.content) content.push({ type: 'text', text: result.content })
  for (const tc of result.toolCalls || []) {
    content.push({
      type: 'tool_use',
      id: tc.id || `toolu_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`,
      name: tc.name,
      input: tc.args || {},
    })
  }
  if (content.length === 0) content.push({ type: 'text', text: '' })
  return {
    id: `msg_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`,
    type: 'message',
    role: 'assistant',
    model: modelId,
    content,
    stop_reason: (result.toolCalls || []).length
      ? 'tool_use'
      : result.stopReason === 'length'
        ? 'max_tokens'
        : 'end_turn',
    stop_sequence: null,
    usage: {
      input_tokens: result.usage?.promptTokens || 0,
      output_tokens: result.usage?.completionTokens || 0,
    },
  }
}

interface CompletionArgs {
  modelId: string
  spec: RequestSpec
  protocol: GatewayProtocol
  stream: boolean
  messages: LLMMessage[]
  tools: ToolDef[]
  temperature: number
  maxTokens?: number
}

async function runCompletion(res: ServerResponse, args: CompletionArgs): Promise<void> {
  const { modelId, spec, protocol, stream, messages, tools, temperature, maxTokens } = args
  const cfg = loadRoutingConfig()
  const circuit = cfg.circuit
  const targets = spec.failover ? spec.targets : spec.targets.slice(0, 1)
  const passes = 1 + (spec.failover ? spec.retries : 0)
  const clientAbort = new AbortController()
  res.on('close', () => {
    if (!res.writableEnded) clientAbort.abort()
  })
  const params: UpstreamRequest = {
    model: modelId,
    publicModel: modelId,
    messages,
    tools,
    temperature,
    maxTokens,
  }
  if (targets.length === 0) {
    sendProtocolError(res, 502, `Route ${modelId} has no targets`, protocol, 'moe_router_error')
    return
  }
  let lastError = 'all targets failed'
  for (let pass = 0; pass < passes; pass++) {
    for (let ti = 0; ti < targets.length; ti++) {
      if (clientAbort.signal.aborted) return
      const target = targets[ti]
      const resolved = resolveTarget(target)
      if (!resolved) {
        lastError = `target entry not configured: ${target.entryId}`
        pushEvent({
          model: modelId,
          action: 'skip',
          target: `${target.entryId}::${target.model}`,
          error: lastError,
        })
        continue
      }
      if (!canAttempt(resolved.key, circuit)) {
        lastError = `circuit open: ${resolved.key}`
        pushEvent({ model: modelId, action: 'skip', target: resolved.key, error: lastError })
        continue
      }
      if (stream) {
        const result = await attemptStream(
          res,
          resolved,
          params,
          spec.timeoutMs,
          clientAbort.signal,
          circuit,
          protocol
        )
        if (result.ok) return
        if (result.aborted) return
        lastError = result.error || 'upstream error'
        pushEvent({
          model: modelId,
          action: ti < targets.length - 1 || pass < passes - 1 ? 'failover' : 'error',
          target: resolved.key,
          error: lastError,
        })
        if (result.committed) return
        if (!isRetryableError(result.status)) {
          sendProtocolError(res, 502, lastError, protocol, 'upstream_error')
          return
        }
        continue
      }
      const result = await attemptNonStream(
        resolved,
        params,
        spec.timeoutMs,
        clientAbort.signal,
        circuit
      )
      if (result.ok) {
        recordUsage(
          resolved.model,
          resolved.provider,
          (result.usage?.promptTokens || 0) + (result.usage?.completionTokens || 0),
          result.usage?.promptTokens || 0,
          result.usage?.completionTokens || 0
        )
        if (protocol === 'anthropic') {
          sendJson(res, 200, formatAnthropicMessage(modelId, result))
        } else {
          const toolCalls = result.toolCalls || []
          const finish = toolCalls.length
            ? 'tool_calls'
            : result.stopReason === 'length'
              ? 'length'
              : 'stop'
          sendJson(res, 200, {
            id: `chatcmpl-${crypto.randomUUID().replace(/-/g, '')}`,
            object: 'chat.completion',
            created: Math.floor(Date.now() / 1000),
            model: modelId,
            choices: [
              {
                index: 0,
                message: {
                  role: 'assistant',
                  content: result.content || (toolCalls.length ? null : ''),
                  ...(toolCalls.length
                    ? {
                        tool_calls: toolCalls.map((tc, index) => ({
                          index,
                          id: tc.id || `call_${index}_${crypto.randomUUID().slice(0, 8)}`,
                          type: 'function',
                          function: { name: tc.name, arguments: JSON.stringify(tc.args || {}) },
                        })),
                      }
                    : {}),
                },
                finish_reason: finish,
              },
            ],
            ...(result.usage ? { usage: openAIUsage(result.usage) } : {}),
          })
        }
        return
      }
      if (result.aborted) return
      lastError = result.error || 'upstream error'
      pushEvent({
        model: modelId,
        action: ti < targets.length - 1 || pass < passes - 1 ? 'failover' : 'error',
        target: resolved.key,
        error: lastError,
      })
      if (!isRetryableError(result.status)) {
        sendProtocolError(res, 502, lastError, protocol, 'upstream_error')
        return
      }
    }
  }
  if (!res.headersSent) {
    sendProtocolError(res, 502, lastError, protocol, 'moe_router_error')
  } else if (!res.writableEnded) {
    res.end()
  }
}

async function handleChat(req: IncomingMessage, res: ServerResponse): Promise<void> {
  let body: Record<string, unknown>
  try {
    const raw = await readBody(req)
    const parsed = raw ? JSON.parse(raw) : {}
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid body')
    body = parsed as Record<string, unknown>
  } catch (e) {
    sendProtocolError(res, 400, `Invalid request body: ${(e as Error).message}`, 'openai')
    return
  }
  const modelId = typeof body.model === 'string' ? body.model.trim() : ''
  if (!modelId) {
    sendProtocolError(res, 400, 'model is required', 'openai')
    return
  }
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    sendProtocolError(res, 400, 'messages must be a non-empty array', 'openai')
    return
  }
  const spec = resolveRequest(modelId)
  if (!spec) {
    sendProtocolError(res, 404, `Unknown model: ${modelId}`, 'openai', 'model_not_found')
    return
  }
  const maxRaw = body.max_completion_tokens ?? body.max_tokens
  const maxTokens = typeof maxRaw === 'number' && maxRaw > 0 ? Math.trunc(maxRaw) : undefined
  await runCompletion(res, {
    modelId,
    spec,
    protocol: 'openai',
    stream: body.stream === true,
    messages: toLLMMessages(body.messages as unknown[]),
    tools: toToolDefs(body.tools),
    temperature: typeof body.temperature === 'number' ? body.temperature : 0.7,
    maxTokens,
  })
}

async function handleAnthropicMessages(req: IncomingMessage, res: ServerResponse): Promise<void> {
  let body: Record<string, unknown>
  try {
    const raw = await readBody(req)
    const parsed = raw ? JSON.parse(raw) : {}
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid body')
    body = parsed as Record<string, unknown>
  } catch (e) {
    sendProtocolError(res, 400, `Invalid request body: ${(e as Error).message}`, 'anthropic')
    return
  }
  const modelId = typeof body.model === 'string' ? body.model.trim() : ''
  if (!modelId) {
    sendProtocolError(res, 400, 'model is required', 'anthropic')
    return
  }
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    sendProtocolError(res, 400, 'messages must be a non-empty array', 'anthropic')
    return
  }
  const spec = resolveRequest(modelId)
  if (!spec) {
    sendProtocolError(res, 404, `Unknown model: ${modelId}`, 'anthropic', 'not_found_error')
    return
  }
  const maxRaw = body.max_tokens
  await runCompletion(res, {
    modelId,
    spec,
    protocol: 'anthropic',
    stream: body.stream === true,
    messages: toAnthropicLLMMessages(body),
    tools: toAnthropicToolDefs(body.tools),
    temperature: typeof body.temperature === 'number' ? body.temperature : 0.7,
    maxTokens: typeof maxRaw === 'number' && maxRaw > 0 ? Math.trunc(maxRaw) : undefined,
  })
}

export async function handleGatewayRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url || '/', 'http://127.0.0.1')
  const method = req.method || 'GET'
  if (method === 'OPTIONS') {
    res.writeHead(204, { 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS' })
    res.end()
    return
  }
  if (url.pathname === '/health' && method === 'GET') {
    sendJson(res, 200, { status: 'ok' })
    return
  }
  if (url.pathname === '/v1/models' && method === 'GET') {
    const catalog = buildCatalog()
    const wantsAnthropic =
      typeof req.headers['anthropic-version'] === 'string' ||
      typeof req.headers['x-api-key'] === 'string'
    if (wantsAnthropic) {
      const data = catalog.map((m) => ({
        type: 'model',
        id: m.id,
        display_name: m.id,
        created_at: new Date().toISOString(),
      }))
      sendJson(res, 200, {
        data,
        has_more: false,
        first_id: data.length ? data[0].id : null,
        last_id: data.length ? data[data.length - 1].id : null,
      })
      return
    }
    const created = Math.floor(Date.now() / 1000)
    sendJson(res, 200, {
      object: 'list',
      data: catalog.map((m) => ({
        id: m.id,
        object: 'model',
        created,
        owned_by: m.source === 'route' ? 'moe-router' : m.provider,
      })),
    })
    return
  }
  if (url.pathname === '/v1/chat/completions' && method === 'POST') {
    await handleChat(req, res)
    return
  }
  if (url.pathname === '/v1/messages' && method === 'POST') {
    await handleAnthropicMessages(req, res)
    return
  }
  sendJson(res, 404, { error: { message: `Not found: ${method} ${url.pathname}` } })
}

// 娴嬭瘯杈呭姪锛氶噸缃綉鍏崇姸鎬侊紙涓嶅叧闂湇鍔★級
export function _resetRoutingStateForTest(): void {
  resetRoutingHealth()
  gatewayError = ''
}
