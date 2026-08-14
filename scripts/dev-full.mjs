// 一键启动：Vite dev server + Electron（dev 模式），零依赖。
// 用法：npm run dev:full
// 流程：spawn vite（5173）→ 轮询端口就绪 → spawn electron → 退出时清理子进程
import { spawn } from 'child_process'
import { createRequire } from 'module'
import net from 'net'

const require = createRequire(import.meta.url)
const pkg = require('../package.json')

const vitePort = 5173
const children = []

function killAll() {
  for (const c of children) {
    try {
      if (!c.killed) c.kill('SIGTERM')
    } catch {
      /* 忽略 */
    }
  }
  process.exit(0)
}

process.on('SIGINT', killAll)
process.on('SIGTERM', killAll)
process.on('exit', () => {
  for (const c of children) {
    try {
      if (!c.killed) c.kill('SIGTERM')
    } catch {
      /* 忽略 */
    }
  }
})

function waitForPort(port, host = '127.0.0.1', timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const start = Date.now()
    const tryConnect = () => {
      const sock = net.connect({ port, host })
      sock.once('connect', () => {
        sock.destroy()
        resolve()
      })
      sock.once('error', () => {
        sock.destroy()
        if (Date.now() - start > timeoutMs) {
          reject(new Error(`port ${port} not ready in ${timeoutMs}ms`))
        } else {
          setTimeout(tryConnect, 300)
        }
      })
    }
    tryConnect()
  })
}

async function main() {
  // 1. 启动 Vite dev server（前台继承 stdio，便于看 HMR 日志）
  console.log('[dev:full] starting vite dev server (port 5173)...')
  const vite = spawn(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'dev'], {
    stdio: 'inherit',
    shell: process.platform === 'win32',
  })
  children.push(vite)
  vite.on('exit', (code) => {
    console.log(`[dev:full] vite exited code=${code}`)
    killAll()
  })

  // 2. 等 Vite 端口就绪
  try {
    await waitForPort(vitePort)
    console.log(`[dev:full] vite ready on http://localhost:${vitePort}`)
  } catch (e) {
    console.error('[dev:full] vite not ready:', e.message)
    killAll()
    return
  }

  // 3. 启动 Electron（dev 模式会 loadURL 5173）
  console.log('[dev:full] starting electron...')
  const electronBin = require.resolve('electron/cli.js')
  const electron = spawn(
    process.execPath,
    [electronBin, '.'],
    {
      stdio: 'inherit',
      env: { ...process.env, ELECTRON_IS_DEV: '1' },
    }
  )
  children.push(electron)
  electron.on('exit', (code) => {
    console.log(`[dev:full] electron exited code=${code}`)
    killAll()
  })
}

main().catch((e) => {
  console.error('[dev:full] failed:', e)
  killAll()
})
