// web_search 工具:DuckDuckGo HTML 搜索(无需 API key)
// 解析搜索结果页,返回 top N 条 { title, url, snippet }
import { type ToolDef } from './workspace'

function _clean(fragment: string): string {
  return fragment
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export const webSearchTool: ToolDef = {
  name: 'web_search',
  description: '用 DuckDuckGo 搜索关键词(无需 API key),返回前 N 条结果(标题/URL/摘要)。',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: '搜索关键词' },
      count: { type: 'number', description: '返回结果数,默认 5,最多 10', default: 5 },
    },
    required: ['query'],
  },
  async invoke(args) {
    const query = String(args.query || '')
    if (!query) throw new Error('query is required')
    const count = Math.min(Math.max((args.count as number) ?? 5, 1), 10)

    const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`
    const resp = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MOE-Agent/1.0)' },
      signal: AbortSignal.timeout(15000),
    })
    if (!resp.ok) throw new Error(`Search HTTP ${resp.status}`)
    const html = await resp.text()

    // DuckDuckGo HTML 结果结构:<a class="result__a" href="...">title</a> + <a class="result__snippet">
    const results: Array<{ title: string; url: string; snippet: string }> = []
    const linkRe = /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi
    const snippetRe = /<a[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/gi
    const links: Array<{ url: string; title: string }> = []
    let m: RegExpExecArray | null
    while ((m = linkRe.exec(html)) !== null) {
      // DuckDuckGo 重定向链接:提取真实 URL
      let href = m[1]
      const uddg = href.match(/[?&]uddg=([^&]+)/)
      if (uddg) {
        try {
          href = decodeURIComponent(uddg[1])
        } catch (_e) {
          /* keep raw */
        }
      }
      links.push({ url: href, title: _clean(m[2]) })
    }
    const snippets: string[] = []
    while ((m = snippetRe.exec(html)) !== null) {
      snippets.push(_clean(m[1]))
    }

    for (let i = 0; i < Math.min(links.length, count); i++) {
      results.push({
        title: links[i].title,
        url: links[i].url,
        snippet: snippets[i] || '',
      })
    }

    if (!results.length) return `No results for: ${query}`
    return JSON.stringify(results, null, 2)
  },
}
