// powershell 工具:Windows PowerShell 命令执行
// 安全:超时 + 输出截断 + 工作目录限定;暂不做完整沙箱
import { spawn } from 'child_process'
import { _resolve, type ToolDef } from './workspace'

const DEFAULT_TIMEOUT = 30000
const MAX_OUTPUT = 100000

export const powershellTool: ToolDef = {
  name: 'powershell',
  description:
    '执行 PowerShell 命令(Windows)。默认超时 30s,输出截断到 100KB。工作目录为工作区根。慎用破坏性命令。',
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'PowerShell 命令或脚本块' },
      timeout: { type: 'number', description: '超时毫秒,默认 30000', default: 30000 },
      cwd: { type: 'string', description: '工作目录(相对工作区根),默认工作区根' },
    },
    required: ['command'],
  },
  async invoke(args, _signal, onPartial) {
    const command = String(args.command || '')
    if (!command) throw new Error('command is required')
    const timeout = Math.min((args.timeout as number) ?? DEFAULT_TIMEOUT, 120000)
    const cwd = args.cwd ? _resolve(String(args.cwd)) : _resolve('.')

    return new Promise<string>((resolve) => {
      const child = spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', command],
        { cwd, env: { ...process.env } }
      )
      let stdout = ''
      let stderr = ''
      let killed = false
      let partialBuf = ''
      const timer = setTimeout(() => {
        killed = true
        child.kill('SIGTERM')
      }, timeout)

      child.stdout.on('data', (d: Buffer) => {
        if (stdout.length < MAX_OUTPUT * 2) stdout += d
        if (onPartial) {
          partialBuf += d.toString('utf8')
          const nl = partialBuf.lastIndexOf('\n')
          if (nl >= 0) {
            onPartial(partialBuf.slice(0, nl))
            partialBuf = partialBuf.slice(nl + 1)
          }
        }
      })
      child.stderr.on('data', (d: Buffer) => {
        if (stderr.length < MAX_OUTPUT) stderr += d
      })
      child.on('error', (e) => {
        clearTimeout(timer)
        resolve(`Error: ${e.message}`)
      })
      child.on('close', (code) => {
        clearTimeout(timer)
        if (onPartial && partialBuf) onPartial(partialBuf)
        let out = stdout
        if (stderr) out += `\n[stderr]\n${stderr}`
        if (out.length > MAX_OUTPUT) out = out.slice(0, MAX_OUTPUT) + '\n[truncated]'
        if (killed) out += `\n[timeout after ${timeout}ms]`
        resolve(`[exit ${code}]\n${out}`)
      })
    })
  },
}
