// daemon 统一入口：--pipe / --port 参数分发到传输层
// Electron 模式: node daemon.js --pipe \\.\pipe\moe-agent
// Standalone 模式: node daemon.js --port 8720
import { configureDispatcher } from './models/llm'
import { startCronScheduler } from './tools/cron'
import { registerTakeoverExitHandler, startRoutingGateway } from './routing/gateway'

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
  // 透传代理环境变量：undici 的 Agent.proxy 只接受单一 URL，
  // https 请求优先 HTTPS_PROXY，缺省回退 HTTP_PROXY（小写变体兼容）
  const proxyUrl = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy
  configureDispatcher(proxyUrl ? { proxy: proxyUrl } : {})

  // cron 调度器：每分钟扫描到期 job（executor 由每次 streamChat 装配时注入，见 chat.ts）
  startCronScheduler()
  registerTakeoverExitHandler()

  if (args.pipe) {
    // Electron 模式：named pipe + CBOR
    const { startPipeTransport } = await import('./transports/pipe')
    startPipeTransport(args.pipe)
    startRoutingGateway()
    console.log(`daemon ready on pipe: ${args.pipe}`)
  } else if (args.port) {
    // Standalone 模式：HTTP + JSON
    const { startHttpTransport } = await import('./transports/http')
    startHttpTransport(args.port)
    startRoutingGateway()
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
