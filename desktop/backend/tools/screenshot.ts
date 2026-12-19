// screenshot 工具（阶段 2）：v1 实现——Windows 主屏截屏（PowerShell CopyFromScreen）；
// url 提供时尝试 Edge/Chrome headless 截图。画面可能含敏感信息 → 默认 ask。
import { spawn } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'
import type { ToolDef } from './workspace'

const MAX_IMG = 8 * 1024 * 1024

const POWER_SHELL_CAPTURE = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$bmp = New-Object System.Drawing.Bitmap($b.Width, $b.Height)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen(0, 0, 0, 0, $bmp.Size)
$ms = New-Object System.IO.MemoryStream
$bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
[Convert]::ToBase64String($ms.ToArray())
`

function findHeadlessBrowser(): string | null {
  if (process.platform !== 'win32') return null
  const candidates = [
    path.join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ]
  for (const c of candidates) {
    if (fs.existsSync(c)) return c
  }
  return null
}

function runCmd(bin: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      resolve(`[timeout after ${timeoutMs}ms]`)
    }, timeoutMs)
    child.stdout.on('data', (d: Buffer) => {
      if (out.length < MAX_IMG) out += d
    })
    child.stderr.on('data', (d: Buffer) => {
      if (err.length < 4096) err += d
    })
    child.on('error', (e) => {
      clearTimeout(timer)
      resolve(`Error: ${e.message}`)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve(`[exit ${code}]\n${out}${err ? `\n[stderr]\n${err}` : ''}`)
    })
  })
}

export const screenshotTool: ToolDef = {
  name: 'screenshot',
  description:
    '截屏：无 url 时截取 Windows 主屏幕（PNG data URL）；提供 url 时用 Edge/Chrome headless 截网页。画面可能含敏感信息,默认需批准。',
  parameters: {
    type: 'object',
    properties: {
      url: { type: 'string', description: '网页 URL(可选)；提供时 headless 截图' },
      width: { type: 'number', description: 'headless 窗口宽(默认 1280)', default: 1280 },
      height: { type: 'number', description: 'headless 窗口高(默认 800)', default: 800 },
    },
  },
  category: 'system',
  truncate: 'none',
  async invoke(args) {
    const url = args.url ? String(args.url) : ''
    if (url) {
      const browser = findHeadlessBrowser()
      if (!browser) return 'Error: no Edge/Chrome found for headless screenshot'
      const outPath = path.join(os.tmpdir(), 'moe-shot.png')
      const width = (args.width as number) ?? 1280
      const height = (args.height as number) ?? 800
      const r = await runCmd(
        browser,
        ['--headless', '--disable-gpu', '--hide-scrollbars', `--window-size=${width},${height}`, `--screenshot=${outPath}`, url],
        30000
      )
      if (!fs.existsSync(outPath)) return `screenshot failed:\n${r.slice(0, 1000)}`
      const b64 = fs.readFileSync(outPath).toString('base64')
      fs.rmSync(outPath, { force: true })
      return `![screenshot ${url}](data:image/png;base64,${b64})`
    }

    if (process.platform !== 'win32') {
      return 'Error: screen capture v1 is Windows-only; provide a url to use headless capture'
    }
    const r = await runCmd('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', POWER_SHELL_CAPTURE], 20000)
    const lines = r.split('\n').filter((l) => l.trim())
    const b64Line = lines.find((l) => l.length > 100)
    if (!b64Line) return `screen capture failed:\n${r.slice(0, 1000)}`
    return `![screen](data:image/png;base64,${b64Line.trim()})`
  },
}
