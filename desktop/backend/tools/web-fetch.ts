// web_fetch 工具:抓取 URL,返回标题 + 正文文本块
// 自包含(不依赖 workspace),复用 router.ts 的 HTML 清理思路
import { type ToolDef } from './workspace'
import fs from 'fs'
import os from 'os'
import path from 'path'

const MAX_BLOCKS = 80
const MAX_BLOCK_LEN = 500
const MAX_TOTAL = 20000

// 内置浏览器当前展示页面的【渲染后 DOM 文本快照】文件路径。
// Electron 主进程(main.ts)在每次导航后用 executeJavaScript 提取 document.body.innerText 写入。
const CURRENT_DOM_PATH = path.join(os.tmpdir(), 'moe-browser-current.json')

// 归一化 URL:去协议、去尾斜杠/哈希、小写,用于比对"同一个页面"
function _normUrl(u: string): string {
  return u
    .replace(/^[a-z]+:\/\//i, '')
    .replace(/\/+$/, '')
    .replace(/#.*$/, '')
    .toLowerCase()
}

// 读取内置浏览器渲染后 DOM 快照;文件缺失/损坏返回 null
function _readRenderedDom(): { url: string; title: string; body: string } | null {
  try {
    if (!fs.existsSync(CURRENT_DOM_PATH)) return null
    const data = JSON.parse(fs.readFileSync(CURRENT_DOM_PATH, 'utf8'))
    if (!data || typeof data.body !== 'string' || !data.url) return null
    return { url: String(data.url), title: String(data.title || ''), body: data.body }
  } catch {
    return null
  }
}

// 内置浏览器当前展示页面的 URL（前端 BrowserPanel 每次导航后上报）。
// web_fetch 不传 url 时默认抓取该页面，实现"抓当前页"语义。
let currentBrowserUrl = ''

export function setCurrentBrowserUrl(url: string): void {
  currentBrowserUrl = url || ''
}

export function getCurrentBrowserUrl(): string {
  return currentBrowserUrl
}

function _cleanHtml(fragment: string): string {
  let t = fragment.replace(/<[^>]+>/g, ' ')
  t = t
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
  return t.replace(/\s+/g, ' ').trim()
}

export const webFetchTool: ToolDef = {
  name: 'web_fetch',
  description:
    '抓取网页 URL,返回标题和正文文本块(已去 HTML 标签),供你(模型)阅读分析。prompt 描述要提取/关注的内容,便于后续加工。' +
    'url 可省略:省略时默认抓取【内置浏览器当前展示的页面】;如需抓取指定页面则显式传 url。' +
    '注意:若用户只是想"打开/浏览网页"(无需提取内容),应改用 open_browser 工具在内置浏览器面板展示。',
  parameters: {
    type: 'object',
    properties: {
      url: { type: 'string', description: '完整 URL(含 http(s)://)。可省略,省略时抓取内置浏览器当前页面' },
      prompt: {
        type: 'string',
        description: '抓取意图/关注内容(必填):说明要获取什么,如"提取安装步骤"',
      },
      max_blocks: { type: 'number', description: '返回文本块上限,默认 80', default: 80 },
    },
    required: ['prompt'],
  },
  category: 'web',
  planSafe: true,
  async invoke(args) {
    let url = String(args.url || '').trim()
    if (!url) {
      // 未显式传 url → 抓内置浏览器当前页面；仍为空则报错
      url = currentBrowserUrl
    }
    if (!url) throw new Error('url is required (or open a page in the built-in browser first)')
    const prompt = String(args.prompt || '').trim()
    if (!prompt) throw new Error('prompt is required: describe what to extract from the page')
    const maxBlocks = Math.min((args.max_blocks as number) ?? MAX_BLOCKS, 200)

    // 优先读内置浏览器【渲染后 DOM】快照:若目标 URL 与当前页面一致,直接返回实时文本。
    // 动态页面(JS 渲染)用 HTTP 重抓只能拿到静态空壳,渲染后 DOM 才是完整内容。
    const dom = _readRenderedDom()
    if (dom && _normUrl(dom.url) === _normUrl(url)) {
      let body = dom.body.trim()
      if (!body) body = '(rendered page has no visible text)'
      if (body.length > MAX_TOTAL) body = body.slice(0, MAX_TOTAL) + '\n\n[truncated]'
      return `Title: ${dom.title || '(none)'}\nIntent: ${prompt}\n[from rendered DOM]\n\n${body}`
    }

    const resp = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MOE-Agent/1.0)' },
      signal: AbortSignal.timeout(15000),
    })
    if (!resp.ok) throw new Error(`HTTP ${resp.status} ${resp.statusText}`)
    const html = await resp.text()

    // 标题
    const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)
    const title = _cleanHtml(titleMatch ? titleMatch[1] : '')

    // 提取语义块:h1-h6, p, li, blockquote, pre
    const blocks: string[] = []
    const seen = new Set<string>()
    const pattern = /<(h[1-6]|p|li|blockquote|pre)\b[^>]*>([\s\S]*?)<\/\1>/gi
    let m: RegExpExecArray | null
    while ((m = pattern.exec(html)) !== null) {
      let text = _cleanHtml(m[2])
      if (text.length < 8) continue
      if (text.length > MAX_BLOCK_LEN) text = text.slice(0, MAX_BLOCK_LEN) + '...'
      const key = text.slice(0, 80)
      if (seen.has(key)) continue
      seen.add(key)
      blocks.push(text)
      if (blocks.length >= maxBlocks) break
    }

    let body = blocks.join('\n\n')
    if (body.length > MAX_TOTAL) body = body.slice(0, MAX_TOTAL) + '\n\n[truncated]'
    return `Title: ${title || '(none)'}\nIntent: ${prompt}\n\n${body || '(no extractable content)'}`
  },
}
