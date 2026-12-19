// Web 面板静态托管：由 daemon 直接服务 Vite 构建产物（dist/index.html + assets/*）。
// 手机/远程浏览器访问 daemon 地址即可打开专家页，API 走同源，不再硬编码 127.0.0.1。
import fs from 'fs'
import path from 'path'

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
}

export interface StaticResponse {
  status: number
  contentType: string
  body: Buffer
  cacheControl?: string
}

/** 默认构建产物目录：可用 MOE_WEB_DIST 覆盖；否则在编译/源码两种布局下探测含 index.html 的 dist */
export function getWebDistDir(): string {
  if (process.env.MOE_WEB_DIST) return process.env.MOE_WEB_DIST
  // 编译后 __dirname=dist/backend → 上一级 dist；源码运行 __dirname=desktop/backend → desktop/dist
  const candidates = [path.resolve(__dirname, '..'), path.resolve(__dirname, '..', 'dist')]
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, 'index.html'))) return c
  }
  return candidates[0]
}

/** 解析静态资源路径：去掉 query 已由调用方处理；防目录穿越；未知路径回退 index.html（SPA） */
export function resolveStatic(
  pathname: string,
  distDir: string = getWebDistDir()
): StaticResponse | null {
  // 只处理 GET 且非 /api 的请求（调用方保证）；这里再做一次防御
  if (pathname.startsWith('/api/')) return null
  let decoded: string
  try {
    decoded = decodeURIComponent(pathname)
  } catch (_e) {
    return null
  }
  const root = path.resolve(distDir)
  const rel = decoded.replace(/^\/+/, '')
  const full = path.resolve(root, rel)

  const serve = (file: string, cacheControl?: string): StaticResponse | null => {
    // 防目录穿越：解析后必须仍在 root 内
    const resolved = path.resolve(file)
    if (resolved !== root && !resolved.startsWith(root + path.sep)) return null
    try {
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) return null
      const ext = path.extname(resolved).toLowerCase()
      return {
        status: 200,
        contentType: MIME[ext] || 'application/octet-stream',
        body: fs.readFileSync(resolved),
        cacheControl,
      }
    } catch (_e) {
      return null
    }
  }

  // 命中真实文件（带 hash 的 assets 长缓存）
  if (rel) {
    const hit = serve(full, /\/assets\//.test(decoded) ? 'public, max-age=31536000, immutable' : undefined)
    if (hit) return hit
  }

  // SPA fallback：所有未知路径回 index.html（前端路由）；构建产物不存在时返回 null 让调用方给提示
  return serve(path.join(root, 'index.html'), 'no-cache')
}
