// web_fetch 工具:抓取 URL,返回标题 + 正文文本块
// 自包含(不依赖 workspace),复用 router.ts 的 HTML 清理思路
import { type ToolDef } from './workspace'

const MAX_BLOCKS = 80
const MAX_BLOCK_LEN = 500
const MAX_TOTAL = 20000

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
    '抓取网页 URL,返回标题和正文文本块(已去 HTML 标签)。prompt 描述要提取/关注的内容,便于后续加工。',
  parameters: {
    type: 'object',
    properties: {
      url: { type: 'string', description: '完整 URL(含 http(s)://)' },
      prompt: {
        type: 'string',
        description: '抓取意图/关注内容(必填):说明要获取什么,如"提取安装步骤"',
      },
      max_blocks: { type: 'number', description: '返回文本块上限,默认 80', default: 80 },
    },
    required: ['url', 'prompt'],
  },
  category: 'web',
  planSafe: true,
  async invoke(args) {
    const url = String(args.url || '')
    if (!url) throw new Error('url is required')
    const prompt = String(args.prompt || '').trim()
    if (!prompt) throw new Error('prompt is required: describe what to extract from the page')
    const maxBlocks = Math.min((args.max_blocks as number) ?? MAX_BLOCKS, 200)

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
