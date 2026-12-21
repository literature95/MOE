// 内置 OCR（Xiaomi-OCR-0）API：复用 api.ts 的双通道 request（IPC / HTTP）。
import { request } from './api'

export interface OcrConfig {
  baseUrl: string
  model: string
  backend: 'openai' | 'ollama'
  maxTokens: number
  temperature: number
}

export interface OcrStatus extends OcrConfig {
  configured: boolean
  reachable: boolean
  hint: string
}

export interface OcrResult {
  text: string
  task: string
  model: string
  usage?: Record<string, unknown>
  elapsed_ms: number
  error?: string
}

export async function fetchOcrConfig(): Promise<OcrConfig> {
  return request('GET', '/api/ocr/config')
}

export async function saveOcrConfig(config: OcrConfig): Promise<OcrConfig> {
  return request('PUT', '/api/ocr/config', { body: config })
}

export async function fetchOcrStatus(): Promise<OcrStatus> {
  return request('GET', '/api/ocr/status')
}

export async function runOcr(body: {
  image_base64?: string
  image_path?: string
  image_url?: string
  task?: string
  question?: string
  prompt?: string
  fields?: string[]
  max_tokens?: number
}): Promise<OcrResult> {
  return request('POST', '/api/ocr', { body })
}
