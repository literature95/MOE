#!/usr/bin/env node
// 提供商目录生成器（Pi generate-models.ts 模式的 MOE 裁剪版）
//
// 模式：
//   默认（离线）：backend/models/providers.seed.json → backend/models/providers.generated.ts
//   --refresh     ：额外拉取 models.dev 实时目录，刷新 default_model / context_window / capabilities
//   --check       ：离线重生成并与现有 generated 对比（不一致 exit 1，供 pre-commit 用）
//
// 数据流：seed（专有元数据，手改） + models.dev（易漂移字段，可选刷新） → generated（提交入库，唯一运行时数据源）
import { readFileSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'
import { fetch as undiciFetch, ProxyAgent } from 'undici'

const __dirname = dirname(fileURLToPath(import.meta.url))
const PROJECT_ROOT = join(__dirname, '..')
const SEED_FILE = join(PROJECT_ROOT, 'backend', 'models', 'providers.seed.json')
const OUT_FILE = join(PROJECT_ROOT, 'backend', 'models', 'providers.generated.ts')
const MODELS_DEV_API = 'https://models.dev/api.json'

const CATEGORIES = new Set([
  'official',
  'cn_official',
  'aggregator',
  'third_party',
  'cloud_provider',
  'local',
])
const API_FORMATS = new Set(['openai_chat', 'anthropic'])
const KNOWN_CAPABILITIES = new Set(['vision', 'tool_calling', 'streaming'])
const REQUIRED_FIELDS = [
  'name',
  'category',
  'base_url',
  'default_model',
  'api_format',
  'capabilities',
  'icon',
  'icon_color',
]

// MOE provider id → models.dev 候选条目 id（未列入的提供商在 refresh 时保持 seed 值并告警）
const REFRESH_SOURCES = {
  openai: ['openai'],
  anthropic: ['anthropic'],
  gemini: ['google'],
  deepseek: ['deepseek'],
  kimi: ['moonshotai', 'moonshotai-cn'],
  qwen: ['alibaba'],
  bailian: ['alibaba'],
  zhipu: ['zai-cn', 'zai', 'bigmodel'],
  stepfun: ['stepfun'],
  minimax: ['minimax'],
  doubao: ['volcengine'],
  baidu: ['qianfan'],
  xiaomi: ['xiaomi'],
  longcat: ['longcat'],
  openrouter: ['openrouter'],
  siliconflow: ['siliconflow'],
  together: ['together'],
  modelscope: ['modelscope'],
  nvidia: ['nvidia'],
  xai: ['xai'],
  azure: ['azure_openai'],
  aws_bedrock: ['amazon-bedrock'],
  ollama: ['ollama'],
}

const args = new Set(process.argv.slice(2))
const refreshMode = args.has('--refresh')
const checkMode = args.has('--check')

function readSeed() {
  return JSON.parse(readFileSync(SEED_FILE, 'utf-8'))
}

function validate(providers) {
  const errors = []
  for (const [id, p] of Object.entries(providers)) {
    if (!/^[a-z_][a-z0-9_]*$/.test(id))
      errors.push(`${id}: 非法 id（须以字母/下划线开头，仅小写字母/数字/下划线，否则生成的 TS 对象键非法）`)
    for (const field of REQUIRED_FIELDS) {
      if (p[field] === undefined || p[field] === '') {
        errors.push(`${id}: 缺少必填字段 ${field}`)
      }
    }
    if (!CATEGORIES.has(p.category)) errors.push(`${id}: 非法 category "${p.category}"`)
    if (!API_FORMATS.has(p.api_format)) errors.push(`${id}: 非法 api_format "${p.api_format}"`)
    if (!/^https?:\/\//.test(p.base_url))
      errors.push(`${id}: base_url 必须以 http(s):// 开头（${p.base_url}）`)
    for (const cap of p.capabilities || []) {
      if (!KNOWN_CAPABILITIES.has(cap)) errors.push(`${id}: 未知 capability "${cap}"`)
    }
    if (
      p.context_window !== undefined &&
      (!Number.isInteger(p.context_window) || p.context_window <= 0)
    ) {
      errors.push(`${id}: context_window 必须是正整数（${p.context_window}）`)
    }
    if (Array.isArray(p.pin)) {
      for (const f of p.pin) {
        if (![...REQUIRED_FIELDS, 'context_window'].includes(f))
          errors.push(`${id}: pin 指向未知字段 "${f}"`)
      }
    }
  }
  return errors
}

function pickDefaultModel(models) {
  const list = Object.entries(models)
  const toolCall = list.find(([, m]) => m.tool_call === true)
  return toolCall ? toolCall[0] : list[0] ? list[0][0] : null
}

function mergeModelsDev(seed, catalog) {
  const merged = structuredClone(seed)
  let matched = 0
  let missed = 0
  for (const [id, entry] of Object.entries(seed)) {
    const candidates = REFRESH_SOURCES[id] || []
    let source = null
    for (const cid of candidates) {
      if (catalog[cid]?.models) {
        source = { cid, catalog: catalog[cid] }
        break
      }
    }
    if (!source) {
      missed++
      continue
    }
    const models = source.catalog.models
    const defaultModel = pickDefaultModel(models)
    const pinned = new Set(entry.pin || [])
    const old = { ...entry }
    if (defaultModel && !pinned.has('default_model')) entry.default_model = defaultModel
    if (!pinned.has('context_window')) {
      const firstCtx = Object.values(models)[0]?.limit?.context
      if (Number.isInteger(firstCtx) && firstCtx > 0) entry.context_window = firstCtx
    }
    if (!pinned.has('capabilities')) {
      const caps = new Set(Array.isArray(entry.capabilities) ? entry.capabilities : [])
      for (const m of Object.values(models)) {
        if (m.tool_call === true) caps.add('tool_calling')
        if (m.modalities?.input?.includes('image')) caps.add('vision')
      }
      entry.capabilities = [...caps]
    }
    delete entry.pin
    const changed = Object.keys(old).some(
      (k) => JSON.stringify(old[k]) !== JSON.stringify(entry[k])
    )
    if (changed) {
      matched++
      const msg = []
      if (old.default_model !== entry.default_model)
        msg.push(`default_model: ${old.default_model} → ${entry.default_model}`)
      if (old.context_window !== entry.context_window)
        msg.push(`context_window: ${old.context_window} → ${entry.context_window}`)
      if (JSON.stringify(old.capabilities) !== JSON.stringify(entry.capabilities))
        msg.push(
          `capabilities: ${JSON.stringify(old.capabilities)} → ${JSON.stringify(entry.capabilities)}`
        )
      console.log(`  ${id}（models.dev/${source.cid}）: ${msg.join('；')}`)
    }
  }
  if (missed > 0) console.log(`  ${missed} 个提供商未在 models.dev 找到对应条目，保持 seed 值`)
  return { merged, matched }
}

function emitValue(v) {
  if (typeof v === 'string') return `'${v}'`
  if (Array.isArray(v)) return `[${v.map((s) => `'${s}'`).join(', ')}]`
  return String(v)
}

const FIELD_ORDER = [...REQUIRED_FIELDS, 'context_window']

function emitTs(providers) {
  const lines = [
    '// GENERATED FILE — DO NOT EDIT.',
    '// 由 scripts/generate-providers.mjs 从 backend/models/providers.seed.json 生成',
    '// 改提供商：编辑 providers.seed.json 后运行 npm run generate:providers（联网刷新：npm run refresh:providers）',
    '/* eslint-disable */',
    '',
    "import type { ProviderInfo } from './providers'",
    '',
    'export const PROVIDERS: Record<string, ProviderInfo> = {',
  ]
  for (const [id, p] of Object.entries(providers)) {
    lines.push(`  ${id}: {`)
    for (const field of FIELD_ORDER) {
      if (p[field] === undefined) continue
      lines.push(`    ${field}: ${emitValue(p[field])},`)
    }
    lines.push('  },')
  }
  lines.push('}')
  return lines.join('\n') + '\n'
}

async function refreshFromModelsDev(seed) {
  console.log('拉取 models.dev 实时目录...')
  const proxy =
    process.env.HTTPS_PROXY ||
    process.env.HTTP_PROXY ||
    process.env.https_proxy ||
    process.env.http_proxy
  const dispatcher = proxy ? new ProxyAgent(proxy) : undefined
  const resp = await undiciFetch(MODELS_DEV_API, {
    dispatcher,
    signal: AbortSignal.timeout(20000),
  })
  if (!resp.ok) throw new Error(`models.dev API 返回 ${resp.status}`)
  const catalog = await resp.json()
  const { merged, matched } = mergeModelsDev(seed, catalog)
  console.log(
    `刷新完成：${matched} 个提供商更新，${Object.keys(seed).length - matched} 个保持 seed 值`
  )
  return merged
}

async function mainRefresh(seed) {
  try {
    const providers = await refreshFromModelsDev(seed)
    const errors2 = validate(providers)
    if (errors2.length > 0) {
      console.error('刷新结果校验失败：')
      for (const e of errors2) console.error(`  ✗ ${e}`)
      process.exit(1)
    }
    const ts = emitTs(providers)
    writeFileSync(OUT_FILE, ts, 'utf-8')
    console.log(`已写入 ${OUT_FILE}（${Object.keys(providers).length} 个提供商）`)
  } catch (e) {
    console.error(`刷新失败：${e.message}`)
    process.exit(1)
  }
}

async function main() {
  const seed = readSeed()
  const errors = validate(seed)
  if (errors.length > 0) {
    console.error(`providers.seed.json 校验失败（${errors.length} 处）：`)
    for (const e of errors) console.error(`  ✗ ${e}`)
    process.exit(1)
  }

  if (refreshMode) {
    await mainRefresh(seed)
    return
  }

  const ts = emitTs(seed)
  if (checkMode) {
    let current = ''
    try {
      // Windows 检出（core.autocrlf=true）会把生成文件转成 CRLF；比较前统一为 LF，
      // 避免行尾差异被误报为「seed 改动未重新生成」而卡住 pre-commit。
      current = readFileSync(OUT_FILE, 'utf-8').replace(/\r\n/g, '\n')
    } catch {
      current = ''
    }
    if (current === ts) {
      console.log('[check] providers.generated.ts 与 seed 一致')
      return
    }
    console.error('[check] providers.generated.ts 与 seed 不一致（seed 改动未重新生成）：')
    const cur = current.split('\n')
    const next = ts.split('\n')
    let shown = 0
    for (let i = 0; i < Math.max(cur.length, next.length) && shown < 10; i++) {
      if (cur[i] !== next[i]) {
        console.error(`  - ${cur[i] ?? ''}`)
        console.error(`  + ${next[i] ?? ''}`)
        shown++
      }
    }
    console.error('请运行 npm run generate:providers 重新生成')
    process.exit(1)
  }

  writeFileSync(OUT_FILE, ts, 'utf-8')
  console.log(`已写入 ${OUT_FILE}（${Object.keys(seed).length} 个提供商）`)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
