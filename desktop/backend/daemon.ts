// daemon 统一入口：--pipe / --port 参数分发到传输层
// Electron 模式: node daemon.js --pipe \\.\pipe\moe-agent [--tag <buildTag>]
// Standalone 模式: node daemon.js --port 8720 [--token <token>] [--tag <buildTag>]
// 启动后写入 ~/.moe/server.json，Electron 主进程据此复用已常驻的后台服务
import { configureDispatcher } from './models/llm'
import { startCronScheduler } from './tools/cron'
import { startRoutingGateway } from './routing/gateway'
import { startMissionScheduler } from './missions/scheduler'
import { startMissionMaintenance } from './missions/maintenance'
import { migrateLegacyHome, removeServiceState, writeServiceState } from './service-state'

// 解析命令行参数
function parseArgs(argv: string[]): {
  pipe?: string
  port?: number
  token?: string
  tag?: string
  host?: string
} {
  const args: { pipe?: string; port?: number; token?: string; tag?: string; host?: string } = {}
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--pipe' && i + 1 < argv.length) {
      args.pipe = argv[++i]
    } else if (arg === '--port' && i + 1 < argv.length) {
      args.port = parseInt(argv[++i], 10)
    } else if (arg === '--token' && i + 1 < argv.length) {
      args.token = argv[++i]
    } else if (arg === '--tag' && i + 1 < argv.length) {
      args.tag = argv[++i]
    } else if (arg === '--host' && i + 1 < argv.length) {
      args.host = argv[++i]
    }
  }
  return args
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])
const isLoopback = (h: string): boolean => LOOPBACK_HOSTS.has(h)

async function main(): Promise<void> {
  const args = parseArgs(process.argv)
  const token = args.token || process.env.MOE_HTTP_TOKEN || ''
  migrateLegacyHome()

  // 配置 undici 全局 Dispatcher（代理/超时）
  // 透传代理环境变量：undici 的 Agent.proxy 只接受单一 URL，
  // https 请求优先 HTTPS_PROXY，缺省回退 HTTP_PROXY（小写变体兼容）
  const proxyUrl =
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy
  configureDispatcher(proxyUrl ? { proxy: proxyUrl } : {})

  // 退出时清理状态文件（SIGKILL/任务管理器强杀留下的陈旧状态由 pid 存活检查兜底）
  const cleanup = (): void => removeServiceState(process.pid)
  process.on('exit', cleanup)
  process.on('SIGINT', () => {
    cleanup()
    process.exit(0)
  })
  process.on('SIGTERM', () => {
    cleanup()
    process.exit(0)
  })

  // cron 调度器：每分钟扫描到期 job（executor 由每次 streamChat 装配时注入，见 chat.ts）
  startCronScheduler()
  // 自治任务调度器：daemon 启动即运行，不依赖聊天/桌面端窗口
  startMissionScheduler()
  // 任务维护调度器：定时记忆整理（可撤销）与只读巡检，不依赖聊天/窗口
  startMissionMaintenance()
  // 消息网关（M4）：按配置装载 webhook/Telegram；动态 import 避免与 router 的循环依赖
  const { startGateways } = await import('./gateway')
  const gatewayNames = startGateways()
  if (gatewayNames.length) console.log(`[gateway] loaded: ${gatewayNames.join(', ')}`)

  // 写入状态文件失败不应让 daemon 退出：传输层已就绪，只是无法被跨进程复用
  const recordState = (state: Parameters<typeof writeServiceState>[0]): void => {
    try {
      writeServiceState(state)
    } catch (e) {
      console.error(
        `[daemon] failed to write service state (${(e as Error).message || e}); continuing without reuse record`
      )
    }
  }

  if (args.pipe) {
    // Electron 模式：named pipe + CBOR
    const { startPipeTransport } = await import('./transports/pipe')
    startPipeTransport(args.pipe)
    startRoutingGateway()
    recordState({
      pid: process.pid,
      mode: 'pipe',
      pipe: args.pipe,
      token: token || undefined,
      tag: args.tag,
      startedAt: new Date().toISOString(),
    })
    console.log(`daemon ready on pipe: ${args.pipe} (pid=${process.pid})`)
  } else if (args.port) {
    // Standalone 模式：HTTP + JSON + Web 面板
    const host = args.host || '127.0.0.1'
    // 安全：非回环监听必须带 token（防止局域网裸奔）
    if (!isLoopback(host) && !token) {
      console.error('拒绝启动：非回环监听（--host ' + host + '）必须通过 --token / MOE_HTTP_TOKEN 配置鉴权')
      process.exit(1)
    }
    const { startHttpTransport } = await import('./transports/http')
    startHttpTransport(args.port, { token, host })
    startRoutingGateway()
    recordState({
      pid: process.pid,
      mode: 'http',
      port: args.port,
      host,
      token: token || undefined,
      tag: args.tag,
      startedAt: new Date().toISOString(),
    })
    console.log(`daemon ready on ${host}:${args.port} (pid=${process.pid})`)
  } else {
    console.error('Usage: node daemon.js --pipe <path> | --port <port>')
    process.exit(1)
  }
}

main().catch((e) => {
  console.error('daemon startup error:', e)
  process.exit(1)
})
