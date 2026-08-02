// 独立启动后端（不依赖 Electron，用于 dev/测试/浏览器模式）
// 通过 spawn 运行编译后的 daemon.js（HTTP 模式，端口 8720）
// 用法：node start-backend.js  （需先 npm run build:backend）
const { spawn } = require('child_process')
const path = require('path')
const fs = require('fs')

const PORT = process.env.MOE_PORT || '8720'
const daemonJs = path.join(__dirname, 'dist', 'backend', 'daemon.js')

if (!fs.existsSync(daemonJs)) {
  console.error('dist/backend/daemon.js 不存在，请先运行: npm run build:backend')
  process.exit(1)
}

const child = spawn(process.execPath, [daemonJs, '--port', PORT], {
  stdio: 'inherit',
})

console.log(`TS backend (HTTP) on http://127.0.0.1:${PORT}`)

function kill(signal) {
  try {
    child.kill(signal)
  } catch (_e) {
    /* 忽略 */
  }
}

process.on('SIGINT', () => kill('SIGINT'))
process.on('SIGTERM', () => kill('SIGTERM'))
child.on('exit', (code) => process.exit(code ?? 0))
