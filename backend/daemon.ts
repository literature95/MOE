// daemon 统一入口：--pipe / --port 参数分发到传输层
// Electron 模式: node daemon.js --pipe \\.\pipe\moe-agent
// Standalone 模式: node daemon.js --port 8720
import { configureDispatcher } from './models/llm'

// 解析命令行参数
function parseArgs(argv: string[]): { pipe?: string; port?: number } {
  const args: { pipe?: string; port?: number } = {}
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--pipe' && i + 1 < argv.length) {
      args.pipe = argv[++i]
    } else if (arg === '--port' && i + 1 < argv.length) {
      args.port = parseInt(argv[++i], 10)
    }
  }
  return args
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv)

  // 配置 undici 全局 Dispatcher（代理/超时）
  configureDispatcher()

  if (args.pipe) {
    // Electron 模式：named pipe + CBOR
    const { startPipeTransport } = await import('./transports/pipe')
    startPipeTransport(args.pipe)
    console.log(`daemon ready on pipe: ${args.pipe}`)
  } else if (args.port) {
    // Standalone 模式：HTTP + JSON
    const { startHttpTransport } = await import('./transports/http')
    startHttpTransport(args.port)
    console.log(`daemon ready on port: ${args.port}`)
  } else {
    console.error('Usage: node daemon.js --pipe <path> | --port <port>')
    process.exit(1)
  }
}

main().catch((e) => {
  console.error('daemon startup error:', e)
  process.exit(1)
})
