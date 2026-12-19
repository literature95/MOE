// MCP 客户端:JSON-RPC 2.0 over stdio(newline-delimited)
// 协议版本 2025-06-18。零依赖:spawn + readline 逐行帧。
import { spawn, type ChildProcess } from 'child_process'
import { createInterface } from 'readline'

export interface McpServerConfig {
  command: string
  args?: string[]
  env?: Record<string, string>
  cwd?: string
}

export interface McpToolInfo {
  name: string
  description?: string
  inputSchema?: Record<string, unknown>
}

export interface McpResourceInfo {
  uri: string
  name?: string
  description?: string
}

export interface McpResourceContent {
  uri: string
  mimeType?: string
  text?: string
}

interface Pending {
  resolve: (v: unknown) => void
  reject: (e: Error) => void
  timer: NodeJS.Timeout
}

export class McpClient {
  readonly name: string
  readonly config: McpServerConfig
  private proc: ChildProcess | null = null
  private nextId = 1
  private pending = new Map<number, Pending>()
  private ready = false
  private stderrTail = ''

  constructor(name: string, config: McpServerConfig) {
    this.name = name
    this.config = config
  }

  get connected(): boolean {
    return this.ready && this.proc !== null
  }

  /** 启动子进程并完成 initialize 握手 */
  async start(timeoutMs = 15000): Promise<void> {
    if (this.ready) return
    const { command, args, env, cwd } = this.config
    const proc = spawn(command, args ?? [], {
      env: { ...process.env, ...env },
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.proc = proc

    const rl = createInterface({ input: proc.stdout! as unknown as NodeJS.ReadableStream })
    rl.on('line', (line) => this.onLine(line))
    proc.stderr!.on('data', (d: Buffer) => {
      const s = d.toString('utf8').trim()
      if (s) this.stderrTail = `${this.stderrTail}\n${s}`.slice(-2000)
    })
    proc.on('error', (e) => {
      this.rejectAll(e)
      this.ready = false
    })
    proc.on('exit', () => {
      this.ready = false
      this.rejectAll(new Error(`MCP server ${this.name} 已退出`))
    })

    try {
      await this.request('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'moe-agent', version: '0.1.0' },
      }, timeoutMs)
      this.sendNotification('notifications/initialized')
      this.ready = true
    } catch (e) {
      this.close()
      throw e
    }
  }

  private onLine(line: string): void {
    let msg: { id?: number; result?: unknown; error?: { message?: string } }
    try {
      msg = JSON.parse(line)
    } catch {
      return
    }
    if (msg.id === undefined || msg.id === null) return
    const p = this.pending.get(msg.id)
    if (!p) return
    this.pending.delete(msg.id)
    clearTimeout(p.timer)
    if (msg.error) {
      p.reject(new Error(msg.error.message || 'MCP 请求错误'))
    } else {
      p.resolve(msg.result)
    }
  }

  private sendNotification(method: string, params?: unknown): void {
    this.proc?.stdin?.write(
      `${JSON.stringify({ jsonrpc: '2.0', method, params: params ?? {} })}\n`
    )
  }

  request<T>(method: string, params?: unknown, timeoutMs = 15000): Promise<T> {
    if (!this.proc || this.proc.killed) {
      return Promise.reject(new Error(`MCP server ${this.name} 未连接`))
    }
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`MCP ${method} 超时(${timeoutMs}ms)`))
      }, timeoutMs)
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer })
      this.proc!.stdin!.write(
        `${JSON.stringify({ jsonrpc: '2.0', id, method, params: params ?? {} })}\n`
      )
    })
  }

  private rejectAll(e: Error): void {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer)
      p.reject(e)
    }
    this.pending.clear()
  }

  async listTools(): Promise<McpToolInfo[]> {
    const r = await this.request<{ tools?: McpToolInfo[] }>('tools/list')
    return (r && r.tools) || []
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<{ content: string; isError: boolean }> {
    const r = await this.request<{ content?: Array<{ type?: string; text?: string }>; isError?: boolean }>(
      'tools/call',
      { name, arguments: args ?? {} }
    )
    const parts = (r && r.content) || []
    return {
      content: parts.map((c) => (c.type === 'image' ? `[image ${(c as { data?: string }).data?.slice(0, 40) ?? ''}…]` : c.text ?? '')).join('\n'),
      isError: !!(r && r.isError),
    }
  }

  async listResources(): Promise<McpResourceInfo[]> {
    const r = await this.request<{ resources?: McpResourceInfo[] }>('resources/list')
    return (r && r.resources) || []
  }

  async readResource(uri: string): Promise<string> {
    const r = await this.request<{ contents?: McpResourceContent[] }>('resources/read', { uri })
    const contents = (r && r.contents) || []
    if (contents.length === 0) throw new Error(`resource ${uri} 无内容`)
    return contents.map((c) => c.text ?? `[binary ${c.mimeType ?? 'unknown'}]`).join('\n')
  }

  close(): void {
    this.ready = false
    try {
      this.proc?.kill()
    } catch {
      /* ignore */
    }
    this.proc = null
    this.rejectAll(new Error(`MCP server ${this.name} 已关闭`))
  }
}
