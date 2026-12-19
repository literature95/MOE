// open_browser 工具:在内置浏览器面板中为用户打开网页
// 通用展示语义:前端监听 tool_start 事件自动打开 BrowserPanel(见 ChatPage.tsx);
// invoke 只做 URL 校验,不发网络请求,立即返回轻量确认。
import { type ToolDef } from './workspace'

const URL_RE = /^https?:\/\/\S+$/i

export const openBrowserTool: ToolDef = {
  name: 'open_browser',
  description:
    '在内置浏览器面板中为用户打开一个网页。这是打开/浏览/查看网页的【唯一】通用工具：' +
    '用户任何"打开XX网站/浏览XX网页/看看XX页面/访问XX"的请求都必须调用此工具，' +
    '例如"打开百度"→ url=https://www.baidu.com，"打开GitHub"→ url=https://github.com。' +
    '不要只回复文字提示，务必调用本工具让浏览器面板展示网页。' +
    '若还需要页面文本做分析，可在打开后再调用 web_fetch。',
  parameters: {
    type: 'object',
    properties: {
      url: { type: 'string', description: '完整 URL(含 http(s)://)' },
    },
    required: ['url'],
  },
  category: 'web',
  planSafe: true,
  isReadOnly: () => true,
  async invoke(args) {
    const url = String(args.url || '').trim()
    if (!URL_RE.test(url)) throw new Error('url must be a full http(s):// URL')
    return `已在内置浏览器面板打开: ${url}\n(面板由前端自动展示;需要页面文本内容请再调用 web_fetch)`
  },
}
