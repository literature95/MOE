// browser_* 工具的核心帮助模块：向 Electron 主进程发起"在内置浏览器当前页执行 JS"的请求。
// 依赖 pipe 传输的反向通道（daemon → 主进程）。HTTP 模式（未连接主进程）时 callMain 直接报错。
import { callMain } from './transports/pipe'

/**
 * 在内置浏览器当前页面执行一段 JS，返回其结果（主进程 executeJavaScript 的返回值）。
 * 页面未打开 / 非 Electron 模式 / JS 抛错时抛 Error。
 */
export async function execInBrowser(code: string): Promise<unknown> {
  const r = await callMain('BROWSER_EXEC', '/', { code })
  if (r.error) {
    throw new Error(r.error)
  }
  return r.data
}